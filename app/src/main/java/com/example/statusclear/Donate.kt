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
 * Placement is deliberate, and quiet:
 *  - a slim one-line strip on Home, in the eye's path but never competing with the main job;
 *  - the real ask on the Done screen, right after a clip is ready — the moment the person
 *    just felt the value — never before it, and never blocking the share button.
 * The ask starts after the 3rd Status, returns at most once every two weeks if waved away,
 * and goes quiet for three months once the donate page has been opened. Asking rarely and
 * at the right moment is what keeps it welcome instead of becoming wallpaper.
 */
object Donate {
    private const val NUDGE_AFTER = 3
    private const val DAY = 24L * 60 * 60 * 1000
    private const val DISMISS_COOLDOWN = 14 * DAY
    private const val OPENED_QUIET = 90 * DAY

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("statusclear", Context.MODE_PRIVATE)

    /** The donate page, or null while donations are switched off on the website. */
    fun url(ctx: Context): String? = Updates.donateUrl(ctx)

    /** Called when a Status is ready (made offline, or delivered by HD+). */
    fun recordSuccess(ctx: Context) {
        val p = prefs(ctx)
        p.edit().putInt("statuses_made", p.getInt("statuses_made", 0) + 1).apply()
    }

    /** How many Statuses this person has made — used to make the ask personal, not generic. */
    fun successes(ctx: Context): Int = prefs(ctx).getInt("statuses_made", 0)

    /** True when the Done-screen note may show: enough value received, and not asked lately. */
    fun shouldNudge(ctx: Context): Boolean {
        if (url(ctx) == null || successes(ctx) < NUDGE_AFTER) return false
        val p = prefs(ctx)
        val now = System.currentTimeMillis()
        // People who waved away the old once-only note: count that as a recent dismissal,
        // so the new note doesn't immediately reappear after updating.
        if (p.getBoolean("donate_nudged", false) && !p.contains("donate_dismissed_at")) {
            p.edit().putLong("donate_dismissed_at", now).apply()
            return false
        }
        val dismissedAt = p.getLong("donate_dismissed_at", 0L)
        val openedAt = p.getLong("donate_opened_at", 0L)
        return now - dismissedAt >= DISMISS_COOLDOWN && now - openedAt >= OPENED_QUIET
    }

    /** "Maybe later" — respected for two weeks, not forever and not until tomorrow. */
    fun setNudged(ctx: Context) =
        prefs(ctx).edit().putLong("donate_dismissed_at", System.currentTimeMillis()).apply()

    fun open(ctx: Context) {
        val link = url(ctx) ?: return
        prefs(ctx).edit().putLong("donate_opened_at", System.currentTimeMillis()).apply()
        try {
            ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            Toast.makeText(ctx, "Open $link in your browser to donate.", Toast.LENGTH_LONG).show()
        }
    }
}
