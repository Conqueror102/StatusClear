package com.example.statusclear

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast

/**
 * Optional donations. The donate link is not in the app: it comes from "donateUrl" in the
 * website's version.json (read by the daily update check). While that's empty, nothing about
 * donating is shown. Nothing about the person is sent; opening the link is their choice.
 *
 * One gentle ask after the person's 5th Status, shown once. Otherwise only a card at the
 * bottom of the home screen and a line in Settings.
 */
object Donate {
    private const val NUDGE_AFTER = 5

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("statusclear", Context.MODE_PRIVATE)

    /** The donate page, or null while donations are switched off on the website. */
    fun url(ctx: Context): String? = Updates.donateUrl(ctx)

    /** Called when a Status is ready (made offline, or delivered by HD+). */
    fun recordSuccess(ctx: Context) {
        val p = prefs(ctx)
        p.edit().putInt("statuses_made", p.getInt("statuses_made", 0) + 1).apply()
    }

    /** True for the one-time "enjoying StatusClear?" note. */
    fun shouldNudge(ctx: Context): Boolean =
        url(ctx) != null && prefs(ctx).getInt("statuses_made", 0) >= NUDGE_AFTER && !prefs(ctx).getBoolean("donate_nudged", false)

    fun setNudged(ctx: Context) = prefs(ctx).edit().putBoolean("donate_nudged", true).apply()

    fun open(ctx: Context) {
        val link = url(ctx) ?: return
        setNudged(ctx)
        try {
            ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            Toast.makeText(ctx, "Open $link in your browser to donate.", Toast.LENGTH_LONG).show()
        }
    }
}
