package com.example.statusclear

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Log
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/**
 * HD+ mode: the finished clip is uploaded to the StatusClear HD+ server, which sends it
 * into the person's WhatsApp chat from the StatusClear number. Videos that *arrive* in a
 * chat skip the phone's ~1.4 Mbps Status compression, so HD+ clips can be ~6 Mbps.
 *
 * Posting: WhatsApp auto-downloads the received video into its own folder. We find that
 * exact file (same byte size, in a WhatsApp folder, after we sent it) and share it straight
 * to My status. If it isn't there yet, the person opens the chat, taps the video to
 * download it, and comes back.
 *
 * Nothing here runs unless the person turns HD+ on. Offline mode never goes online.
 */
object HdPlus {
    private const val TAG = "StatusClear"
    /** Used until the website's version.json says otherwise (see [Updates]). */
    const val DEFAULT_SERVER = "https://statusclear-hd-46vd.onrender.com"

    class HdError(message: String, val httpCode: Int = 0) : IOException(message)

    data class ConnectCode(val code: String, val waLink: String?)
    data class Me(val linked: Boolean, val clipsToday: Int, val clipsPerDay: Int, val online: Boolean)

    /** What we sent, so we can find WhatsApp's copies later (even after the app restarts). */
    data class Delivery(val sentAt: Long, val sizes: List<Long>, val botNumber: String?) {
        fun toJson() = JSONObject().put("sentAt", sentAt).put("sizes", JSONArray(sizes)).put("bot", botNumber ?: "").toString()
        companion object {
            fun fromJson(s: String?): Delivery? = runCatching {
                val j = JSONObject(s ?: return null)
                val a = j.getJSONArray("sizes")
                Delivery(j.getLong("sentAt"), List(a.length()) { a.getLong(it) }, j.optString("bot").ifBlank { null })
            }.getOrNull()
        }
    }

    // ---------------------------------------------------------------- state

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("statusclear_hd", Context.MODE_PRIVATE)

    fun server(ctx: Context): String = prefs(ctx).getString("server", null) ?: DEFAULT_SERVER
    fun setServer(ctx: Context, url: String) = prefs(ctx).edit().putString("server", url.trimEnd('/')).apply()

    private fun token(ctx: Context): String? = prefs(ctx).getString("token", null)
    fun isConnected(ctx: Context) = token(ctx) != null && prefs(ctx).getBoolean("linked", false)
    /** HD+ is used for new clips: connected and switched on. */
    fun isOn(ctx: Context) = isConnected(ctx) && prefs(ctx).getBoolean("enabled", true)
    fun setEnabled(ctx: Context, on: Boolean) = prefs(ctx).edit().putBoolean("enabled", on).apply()
    fun botNumber(ctx: Context): String? = prefs(ctx).getString("bot", null)

    /** The person agreed to the "your clip goes through our server" note. */
    fun consented(ctx: Context) = prefs(ctx).getBoolean("consent", false)
    fun setConsented(ctx: Context) = prefs(ctx).edit().putBoolean("consent", true).apply()

    fun lastDelivery(ctx: Context): Delivery? = Delivery.fromJson(prefs(ctx).getString("delivery", null))
    private fun saveDelivery(ctx: Context, d: Delivery) = prefs(ctx).edit().putString("delivery", d.toJson()).apply()

    // ---------------------------------------------------------------- connect

    /** Gets a connect code (a new device the first time). Open [ConnectCode.waLink] next. */
    fun requestCode(ctx: Context): ConnectCode {
        val existing = token(ctx)
        val j = if (existing != null) {
            try {
                call(ctx, "POST", "/api/devices/me/code", auth = true)
            } catch (e: HdError) {
                if (e.httpCode != 401) throw e
                prefs(ctx).edit().remove("token").putBoolean("linked", false).apply()
                return requestCode(ctx)
            }
        } else {
            call(ctx, "POST", "/api/devices", auth = false).also {
                prefs(ctx).edit().putString("token", it.getString("token")).putBoolean("linked", false).apply()
            }
        }
        val link = j.optString("waLink").ifBlank { null }
        link?.let { Uri.parse(it).lastPathSegment }?.let { prefs(ctx).edit().putString("bot", it).apply() }
        return ConnectCode(j.getString("code"), link)
    }

    /** Asks the server whether the connect message arrived; remembers the answer. */
    fun me(ctx: Context): Me {
        val j = call(ctx, "GET", "/api/devices/me", auth = true)
        val me = Me(j.optBoolean("linked"), j.optInt("clipsToday"), j.optInt("clipsPerDay"), j.optBoolean("online"))
        prefs(ctx).edit().putBoolean("linked", me.linked).apply()
        return me
    }

    fun disconnect(ctx: Context) {
        runCatching { call(ctx, "DELETE", "/api/devices/me", auth = true) }
        prefs(ctx).edit().remove("token").putBoolean("linked", false).remove("delivery").apply()
    }

    // ---------------------------------------------------------------- deliver

    /**
     * Uploads every clip, then waits until the server has sent them all to WhatsApp.
     * [onProgress]: (0..1 over the whole job, message to show).
     */
    fun deliver(ctx: Context, files: List<File>, isCancelled: () -> Boolean, onProgress: (Float, String) -> Unit): Delivery {
        val sentAt = System.currentTimeMillis()
        val ids = files.mapIndexed { i, f ->
            upload(ctx, f, i + 1, files.size, isCancelled) { p ->
                val label = if (files.size > 1) "Sending clip ${i + 1} of ${files.size} to WhatsApp" else "Sending to WhatsApp"
                onProgress(((i + p) / files.size) * 0.85f, label)
            }
        }
        val deadline = System.currentTimeMillis() + 15 * 60_000
        while (true) {
            if (isCancelled()) throw Transcoder.CancelledException()
            val states = ids.map { id -> call(ctx, "GET", "/api/clips/$id", auth = true) }
            states.firstOrNull { it.optString("status") == "failed" }?.let {
                throw HdError(it.optString("error").ifBlank { "WhatsApp didn't accept the video. Try again." })
            }
            val sent = states.count { it.optString("status") == "sent" }
            if (sent == ids.size) break
            val waiting = states.firstOrNull { it.optString("status") == "queued" }?.optInt("position") ?: 0
            onProgress(0.85f + 0.15f * sent / ids.size, if (waiting > 1) "In line… ($waiting ahead)" else "Delivering to your WhatsApp…")
            if (System.currentTimeMillis() > deadline) throw HdError("WhatsApp is taking too long. Check the StatusClear chat in a few minutes.")
            Thread.sleep(2000)
        }
        val delivery = Delivery(sentAt, files.map { it.length() }, botNumber(ctx))
        saveDelivery(ctx, delivery)
        onProgress(1f, "Delivered")
        return delivery
    }

    private fun upload(ctx: Context, file: File, index: Int, count: Int, isCancelled: () -> Boolean, onProgress: (Float) -> Unit): String {
        val conn = open(ctx, "POST", "/api/clips", auth = true).apply {
            doOutput = true
            setFixedLengthStreamingMode(file.length())
            setRequestProperty("Content-Type", "video/mp4")
            setRequestProperty("X-Clip-Index", "$index")
            setRequestProperty("X-Clip-Count", "$count")
            readTimeout = 180_000
        }
        try {
            conn.outputStream.use { out ->
                file.inputStream().use { input ->
                    val buf = ByteArray(64 * 1024)
                    var sent = 0L
                    while (true) {
                        if (isCancelled()) throw Transcoder.CancelledException()
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        sent += n
                        onProgress(sent.toFloat() / file.length())
                    }
                }
            }
            return read(conn).getString("id")
        } finally {
            conn.disconnect()
        }
    }

    // ---------------------------------------------------------------- post

    /** Opens the StatusClear chat in WhatsApp, where the clip is forwarded to My status. */
    fun openChat(ctx: Context, d: Delivery?) {
        val number = d?.botNumber ?: botNumber(ctx)
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(if (number != null) "https://wa.me/$number" else "https://wa.me/"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        listOf("com.whatsapp", "com.whatsapp.w4b").firstOrNull { Sharing.isInstalled(ctx, it) }?.let { intent.setPackage(it) }
        runCatching { ctx.startActivity(intent) }
    }

    // ---------------------------------------------------------------- http

    private fun open(ctx: Context, method: String, path: String, auth: Boolean): HttpURLConnection {
        val conn = URL(server(ctx) + path).openConnection() as HttpURLConnection
        conn.requestMethod = method
        // Render's free plan can take ~30 s to wake up.
        conn.connectTimeout = 45_000
        conn.readTimeout = 60_000
        conn.setRequestProperty("Accept", "application/json")
        conn.setRequestProperty("User-Agent", "StatusClear/${Updates.versionCode(ctx)}")
        if (auth) conn.setRequestProperty("Authorization", "Bearer " + (token(ctx) ?: throw HdError("Connect WhatsApp first.", 401)))
        return conn
    }

    private fun call(ctx: Context, method: String, path: String, auth: Boolean): JSONObject {
        val conn = open(ctx, method, path, auth)
        if (method == "POST") {
            conn.doOutput = true
            conn.setFixedLengthStreamingMode(0)
            conn.outputStream.close()
        }
        return try { read(conn) } finally { conn.disconnect() }
    }

    private fun read(conn: HttpURLConnection): JSONObject {
        val code = try {
            conn.responseCode
        } catch (e: IOException) {
            throw HdError("Couldn't reach StatusClear HD+. Check your internet connection.")
        }
        val body = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() }.orEmpty()
        val json = runCatching { JSONObject(body.ifBlank { "{}" }) }.getOrDefault(JSONObject())
        if (code !in 200..299) throw HdError(json.optString("error").ifBlank { "HD+ is unavailable right now (error $code)." }, code)
        return json
    }
}
