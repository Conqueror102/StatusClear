package com.example.statusclear

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import android.widget.Toast
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Update notice. Once a day (if allowed) the app reads a tiny file from the website,
 * `version.json`, which says the latest version, what's new and where the APKs are.
 * Nothing about the person is sent. "Update now" downloads the APK for this phone's CPU,
 * checks its SHA-256 against version.json, and opens Android's installer.
 *
 * version.json can also move the HD+ server ("hdServer") and switch the donate link
 * ("donateUrl", see [Donate]) on or off, without an app update.
 */
object Updates {
    const val SITE = "https://statusclear.hub2.workers.dev/"
    private const val VERSION_URL = SITE + "version.json"
    private const val CHECK_EVERY_MS = 20L * 60 * 60 * 1000
    private val SHA256_RE = Regex("^[0-9a-fA-F]{64}$")

    /** Shown once after updating to this version. Keep in step with version.json. */
    val WHATS_NEW = listOf(
        "Trim videos, add music from your phone and put text on videos or photos.",
        "Add a caption and send the prepared video ID from your linked WhatsApp or WhatsApp Business chat to receive your HD+ clips.",
        "Join the StatusClear community for updates and feedback, or chip in to keep HD+ running."
    )

    data class Release(
        val versionCode: Long,
        val versionName: String,
        val notes: List<String>,
        val critical: Boolean,
        val apkUrl: String?,
        val apkSha256: String?
    )

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("statusclear_updates", Context.MODE_PRIVATE)

    fun version(ctx: Context): String = runCatching {
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName
    }.getOrNull() ?: ""

    fun versionCode(ctx: Context): Long = runCatching {
        val p = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
        if (Build.VERSION.SDK_INT >= 28) p.longVersionCode else @Suppress("DEPRECATION") p.versionCode.toLong()
    }.getOrDefault(0L)

    /** Fetches version.json at most once a day (or now if [force]). Never throws. */
    fun check(ctx: Context, force: Boolean = false) {
        val p = prefs(ctx)
        if (!force && (!Prefs.autoUpdateCheck(ctx) || System.currentTimeMillis() - p.getLong("checked_at", 0) < CHECK_EVERY_MS)) return
        try {
            val conn = URL(VERSION_URL).openConnection() as HttpURLConnection
            conn.connectTimeout = 15_000
            conn.readTimeout = 15_000
            conn.setRequestProperty("Cache-Control", "no-cache")
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            conn.disconnect()
            val j = JSONObject(body)
            j.optString("hdServer").takeIf { it.startsWith("https://") }?.let { HdPlus.setServer(ctx, it) }
            p.edit().putString("release", body).putLong("checked_at", System.currentTimeMillis()).apply()
        } catch (e: Exception) {
            Log.i("StatusClear", "update check failed: ${e.message}")
        }
    }

    /** "donateUrl" from the last version.json, or null while donations are off. */
    fun donateUrl(ctx: Context): String? = runCatching {
        JSONObject(prefs(ctx).getString("release", null) ?: return null)
            .optString("donateUrl").trim().takeIf { it.startsWith("https://") }
    }.getOrNull()

    /** A newer release than this one (and not dismissed, unless it's critical). */
    fun available(ctx: Context): Release? {
        val r = parse(prefs(ctx).getString("release", null)) ?: return null
        if (r.versionCode <= versionCode(ctx)) return null
        if (!r.critical && prefs(ctx).getLong("dismissed", 0) >= r.versionCode) return null
        return r
    }

    fun dismiss(ctx: Context, r: Release) = prefs(ctx).edit().putLong("dismissed", r.versionCode).apply()

    /** True once, on the first launch after an update. */
    fun showWhatsNew(ctx: Context): Boolean {
        val p = prefs(ctx)
        val last = p.getLong("last_run", 0)
        val now = versionCode(ctx)
        if (last == now) return false
        p.edit().putLong("last_run", now).apply()
        return last != 0L // not on a fresh install
    }

    private fun parse(body: String?): Release? = runCatching {
        val j = JSONObject(body ?: return null)
        val notes = j.optJSONArray("notes")
        val apks = j.optJSONObject("apks")
        val abi = Build.SUPPORTED_ABIS.firstOrNull { apks?.has(it) == true }
        val apk = abi?.let { apks?.getJSONObject(it) }
        // Only offer a download we can verify: HTTPS and a SHA-256 to check it against.
        val url = apk?.optString("url")?.trim()?.takeIf { it.startsWith("https://") }
        val sha = apk?.optString("sha256")?.trim()?.takeIf { SHA256_RE.matches(it) }
        Release(
            j.getLong("versionCode"),
            j.getString("versionName"),
            List(notes?.length() ?: 0) { notes!!.getString(it) },
            j.optBoolean("critical"),
            url.takeIf { sha != null },
            sha.takeIf { url != null }
        )
    }.getOrNull()

    /** Downloads the APK into the cache and checks it. [onProgress] 0..1. */
    fun download(ctx: Context, r: Release, onProgress: (Float) -> Unit): File {
        val url = r.apkUrl ?: throw IllegalStateException("No download for this phone.")
        val expected = r.apkSha256 ?: throw IllegalStateException("No download for this phone.")
        val dir = File(ctx.cacheDir, "updates").apply { mkdirs() }
        dir.listFiles()?.forEach { it.delete() }
        val out = File(dir, "StatusClear-${r.versionName}.apk")
        val digest = MessageDigest.getInstance("SHA-256")
        // GitHub release links redirect across hosts; follow them by hand.
        var target = URL(url)
        var conn: HttpURLConnection
        var hops = 0
        while (true) {
            conn = (target.openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 20_000
                readTimeout = 60_000
            }
            if (conn.responseCode !in 300..399 || hops++ >= 5) break
            val next = conn.getHeaderField("Location")
            conn.disconnect()
            target = URL(target, next)
            if (target.protocol != "https") throw IllegalStateException("Download failed (insecure link).")
        }
        try {
            if (conn.responseCode != 200) throw IllegalStateException("Download failed (${conn.responseCode}).")
            val total = conn.contentLengthLong
            conn.inputStream.use { input ->
                out.outputStream().use { output ->
                    val buf = ByteArray(64 * 1024)
                    var read = 0L
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        output.write(buf, 0, n)
                        digest.update(buf, 0, n)
                        read += n
                        if (total > 0) onProgress(read.toFloat() / total)
                    }
                }
            }
        } finally {
            conn.disconnect()
        }
        val sha = digest.digest().joinToString("") { "%02x".format(it) }
        if (!sha.equals(expected, ignoreCase = true)) {
            out.delete()
            throw IllegalStateException("The download was damaged. Try again.")
        }
        return out
    }

    /**
     * Opens Android's installer. The first time, Android asks the person to allow
     * StatusClear to install apps; returns false then (call again when they come back).
     */
    fun install(activity: Activity, apk: File): Boolean {
        if (Build.VERSION.SDK_INT >= 26 && !activity.packageManager.canRequestPackageInstalls()) {
            Toast.makeText(activity, "Allow StatusClear to install the update, then go back.", Toast.LENGTH_LONG).show()
            runCatching {
                activity.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
                )
            }
            return false
        }
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", apk)
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        return runCatching { activity.startActivity(intent) }.isSuccess
    }

    fun openSite(ctx: Context) {
        try {
            ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(SITE)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            Toast.makeText(ctx, "Open $SITE in your browser to get the latest version.", Toast.LENGTH_LONG).show()
        }
    }
}
