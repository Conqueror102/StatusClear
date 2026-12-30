package com.example.statusclear

import android.content.Context
import android.content.Intent
import android.net.Uri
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
 * The user chooses WhatsApp or WhatsApp Business and taps Send to request the clips.
 *
 * Nothing here runs unless the person turns HD+ on. Offline mode never goes online.
 */
object HdPlus {
    /** Used until the website's version.json says otherwise (see [Updates]). */
    const val DEFAULT_SERVER = "https://statusclear-hd-46vd.onrender.com"

    class HdError(message: String, val httpCode: Int = 0) : IOException(message)

    data class ConnectCode(val code: String, val waLink: String?)
    data class Me(val linked: Boolean, val clipsToday: Int, val clipsPerDay: Int, val online: Boolean)

    data class Delivery(val link: String, val expiresAt: Long)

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

    /** One private chat request collects the complete upload, including split clips. */
    fun deliver(ctx: Context, files: List<File>, isCancelled: () -> Boolean, caption: String = "",
                onProgress: (Float, String) -> Unit): Delivery {
        var requestId: String? = null
        var link = ""
        files.forEachIndexed { i, file ->
            if (isCancelled()) throw Transcoder.CancelledException()
            val response = upload(ctx, file, i + 1, files.size, requestId, caption, isCancelled) { p ->
                onProgress((i + p) / files.size, "Uploading clip ${i + 1} of ${files.size}")
            }
            requestId = response.getString("requestId")
            if (i == files.lastIndex) link = response.getString("waLink")
        }
        if (Uri.parse(link).host != "wa.me") throw HdError("Could not open the clip request.")
        return Delivery(link, System.currentTimeMillis() + 15 * 60_000)
    }

    private fun upload(ctx: Context, file: File, index: Int, count: Int, requestId: String?,
                       caption: String, isCancelled: () -> Boolean, onProgress: (Float) -> Unit): JSONObject {
        val conn = open(ctx, "POST", "/api/requests", auth = true).apply {
            doOutput = true
            setFixedLengthStreamingMode(file.length())
            setRequestProperty("Content-Type", "video/mp4")
            setRequestProperty("X-Clip-Index", "$index")
            setRequestProperty("X-Clip-Count", "$count")
            requestId?.let { setRequestProperty("X-Request-Id", it) }
            if (index == 1 && caption.isNotBlank()) setRequestProperty("X-Clip-Caption", Uri.encode(caption.trim()))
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
            return read(conn)
        } finally {
            conn.disconnect()
        }
    }

    // ---------------------------------------------------------------- post

    fun openChat(ctx: Context, d: Delivery?) {
        if (d == null || d.expiresAt <= System.currentTimeMillis()) {
            android.widget.Toast.makeText(ctx, "This request expired. Prepare your clip again.", android.widget.Toast.LENGTH_LONG).show()
            return
        }
        openLink(ctx, d.link)
    }

    fun openLink(ctx: Context, link: String) {
        val uri = Uri.parse(link)
        val apps = listOf("com.whatsapp", "com.whatsapp.w4b").filter { Sharing.isInstalled(ctx, it) }
        val intents = apps.map { Intent(Intent.ACTION_VIEW, uri).setPackage(it) }
        val intent = when (intents.size) {
            0 -> Intent(Intent.ACTION_VIEW, uri)
            1 -> intents.first()
            else -> Intent.createChooser(intents.first(), "Choose your linked WhatsApp account")
                .putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(intents.last()))
        }
        runCatching { ctx.startActivity(intent) }.onFailure {
            android.widget.Toast.makeText(ctx, "Open WhatsApp on this phone and try again.", android.widget.Toast.LENGTH_LONG).show()
        }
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
