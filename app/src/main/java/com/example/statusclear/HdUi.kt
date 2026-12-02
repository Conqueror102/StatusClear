package com.example.statusclear

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.SystemUpdate
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** What the HD+ card shows. */
data class HdUi(
    val connected: Boolean = false,
    val enabled: Boolean = true,
    /** Waiting for the person to send the connect message in WhatsApp. */
    val code: String? = null,
    val busy: Boolean = false,
    val clipsToday: Int = 0,
    val clipsPerDay: Int = 0,
    val error: String? = null
)

/** Update banner state. */
data class UpdateUi(
    val release: Updates.Release? = null,
    /** 0..1 while downloading, null otherwise. */
    val downloading: Float? = null,
    val error: String? = null
)

private val OnGreen = Color(0xFF04210F)

@Composable
private fun GreenButton(text: String, onClick: () -> Unit, enabled: Boolean = true) {
    Button(
        onClick = onClick,
        enabled = enabled,
        colors = ButtonDefaults.buttonColors(containerColor = Palette.Green, contentColor = OnGreen)
    ) { Text(text, fontWeight = FontWeight.SemiBold) }
}

// ---------------------------------------------------------------- HD+

@Composable
fun HdPlusCard(hd: HdUi, onConnect: () -> Unit, onOpenWhatsApp: () -> Unit, onCancel: () -> Unit, onToggle: (Boolean) -> Unit, onDisconnect: () -> Unit) {
    var askConsent by remember { mutableStateOf(false) }
    var confirmDisconnect by remember { mutableStateOf(false) }
    SectionCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier.size(34.dp).clip(RoundedCornerShape(10.dp)).background(Palette.GreenDim),
                contentAlignment = Alignment.Center
            ) { Icon(Icons.Filled.AutoAwesome, null, tint = Palette.Green, modifier = Modifier.size(20.dp)) }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("HD+", fontWeight = FontWeight.Bold, fontSize = 17.sp)
                    Spacer(Modifier.width(8.dp))
                    Text(
                        "BETA", fontSize = 10.sp, fontWeight = FontWeight.Bold, color = Palette.Green,
                        modifier = Modifier.clip(RoundedCornerShape(6.dp)).background(Palette.GreenDim).padding(horizontal = 6.dp, vertical = 2.dp)
                    )
                }
                Text(
                    when {
                        hd.connected -> if (hd.clipsPerDay > 0) "Connected · ${hd.clipsToday} of ${hd.clipsPerDay} clips used today" else "Connected to your WhatsApp"
                        hd.code != null -> "Waiting for your message…"
                        else -> "Full-HD Status, delivered to your WhatsApp"
                    },
                    color = Palette.Muted, fontSize = 13.sp
                )
            }
            if (hd.connected) {
                Switch(
                    checked = hd.enabled, onCheckedChange = onToggle,
                    colors = SwitchDefaults.colors(checkedTrackColor = Palette.Green)
                )
            }
        }
        Spacer(Modifier.height(12.dp))
        when {
            hd.connected -> {
                Text(
                    if (hd.enabled) "New videos are sent to the StatusClear chat in WhatsApp at about 3× the quality, then posted to your Status from there."
                    else "HD+ is off. Videos are made on your phone only (Status-safe).",
                    color = Palette.Muted, fontSize = 13.sp, lineHeight = 18.sp
                )
                Spacer(Modifier.height(6.dp))
                TextButton(onClick = { confirmDisconnect = true }) { Text("Disconnect WhatsApp", color = Palette.Muted, fontSize = 13.sp) }
            }
            hd.code != null -> {
                StepRow(1, "Tap Send in WhatsApp", "The message \"Connect ${hd.code}\" is already typed for you.")
                StepRow(2, "Come back here", "We'll see your message and turn HD+ on.", last = true)
                Spacer(Modifier.height(12.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    GreenButton("Open WhatsApp", onOpenWhatsApp)
                    TextButton(onClick = onCancel) { Text("Cancel", color = Palette.Text) }
                }
            }
            else -> {
                Text(
                    "WhatsApp squeezes videos you upload from your phone. With HD+, StatusClear's WhatsApp number sends your video to you instead, so it keeps its quality. Connect once, then use StatusClear as usual.",
                    color = Palette.Muted, fontSize = 13.sp, lineHeight = 18.sp
                )
                Spacer(Modifier.height(12.dp))
                GreenButton(if (hd.busy) "Connecting…" else "Connect WhatsApp", { askConsent = true }, enabled = !hd.busy)
            }
        }
        hd.error?.let {
            Spacer(Modifier.height(8.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Filled.ErrorOutline, null, tint = Palette.Danger, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text(it, color = Palette.Danger, fontSize = 13.sp)
            }
        }
    }

    if (askConsent) {
        AlertDialog(
            onDismissRequest = { askConsent = false },
            title = { Text("How HD+ works") },
            text = {
                Text(
                    "• Your video is still prepared on this phone. Only the finished clip is uploaded.\n" +
                        "• Our server sends it to your WhatsApp from the StatusClear number, then deletes it.\n" +
                        "• We keep only a random ID for this phone and the chat it's connected to.\n" +
                        "• Offline mode stays available and never goes online.",
                    lineHeight = 20.sp
                )
            },
            confirmButton = { TextButton(onClick = { askConsent = false; onConnect() }) { Text("Connect", color = Palette.Green) } },
            dismissButton = { TextButton(onClick = { askConsent = false }) { Text("Not now") } },
            containerColor = Palette.CardHi
        )
    }
    if (confirmDisconnect) {
        AlertDialog(
            onDismissRequest = { confirmDisconnect = false },
            title = { Text("Disconnect HD+?") },
            text = { Text("StatusClear will forget your WhatsApp chat. You can connect again any time.") },
            confirmButton = { TextButton(onClick = { confirmDisconnect = false; onDisconnect() }) { Text("Disconnect", color = Palette.Danger) } },
            dismissButton = { TextButton(onClick = { confirmDisconnect = false }) { Text("Keep") } },
            containerColor = Palette.CardHi
        )
    }
}

// ---------------------------------------------------------------- updates

@Composable
fun UpdateCard(u: UpdateUi, onUpdate: () -> Unit, onLater: () -> Unit) {
    val r = u.release ?: return
    Surface(color = Palette.GreenDim, shape = RoundedCornerShape(20.dp), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Filled.SystemUpdate, null, tint = Palette.Green, modifier = Modifier.size(20.dp))
                Spacer(Modifier.width(8.dp))
                Text(
                    if (r.critical) "Important update: v${r.versionName}" else "Update available: v${r.versionName}",
                    fontWeight = FontWeight.SemiBold, fontSize = 16.sp
                )
            }
            if (r.notes.isNotEmpty()) {
                Spacer(Modifier.height(6.dp))
                r.notes.take(4).forEach { Text("• $it", color = Palette.Text, fontSize = 13.sp, lineHeight = 18.sp) }
            }
            Spacer(Modifier.height(10.dp))
            val progress = u.downloading
            if (progress != null) {
                LinearProgressIndicator(
                    progress = { progress }, color = Palette.Green, trackColor = Palette.Line,
                    modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp))
                )
                Spacer(Modifier.height(6.dp))
                Text("Downloading… ${(progress * 100).toInt()}%", color = Palette.Muted, fontSize = 12.sp)
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GreenButton("Update now", onUpdate)
                    if (!r.critical) TextButton(onClick = onLater) { Text("Later", color = Palette.Text) }
                }
            }
            u.error?.let {
                Spacer(Modifier.height(6.dp))
                Text(it, color = Palette.Danger, fontSize = 13.sp)
            }
        }
    }
}

@Composable
fun WhatsNewCard(onClose: () -> Unit) {
    SectionCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Filled.CheckCircle, null, tint = Palette.Green, modifier = Modifier.size(20.dp))
            Spacer(Modifier.width(8.dp))
            Text("What's new", fontWeight = FontWeight.SemiBold, fontSize = 16.sp, modifier = Modifier.weight(1f))
            TextButton(onClick = onClose) { Text("Got it", color = Palette.Green) }
        }
        Updates.WHATS_NEW.forEach { Text("• $it", color = Palette.Muted, fontSize = 13.sp, lineHeight = 19.sp) }
    }
}

// ---------------------------------------------------------------- settings

@Composable
fun SettingsCard(partSeconds: Int, onPartSeconds: (Int) -> Unit, autoUpdate: Boolean, onAutoUpdate: (Boolean) -> Unit, onDonate: (() -> Unit)? = null) {
    SectionCard {
        Text("Settings", fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
        Spacer(Modifier.height(12.dp))
        Text("Status clip length", fontWeight = FontWeight.Medium)
        Text("Long videos are split into clips of this length.", color = Palette.Muted, fontSize = 13.sp)
        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf(90, 60, 30).forEach { s ->
                val selected = s == partSeconds
                Text(
                    "$s s",
                    Modifier
                        .clip(RoundedCornerShape(10.dp))
                        .background(if (selected) Palette.GreenDim else Palette.CardHi)
                        .border(1.5.dp, if (selected) Palette.Green else Palette.Line, RoundedCornerShape(10.dp))
                        .clickable { onPartSeconds(s) }
                        .padding(horizontal = 16.dp, vertical = 8.dp),
                    color = if (selected) Palette.Green else Palette.Text,
                    fontWeight = FontWeight.SemiBold
                )
            }
        }
        Spacer(Modifier.height(14.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("Check for updates", fontWeight = FontWeight.Medium)
                Text("Once a day, reads a small file from our website. Nothing about you is sent.", color = Palette.Muted, fontSize = 13.sp, lineHeight = 18.sp)
            }
            Switch(checked = autoUpdate, onCheckedChange = onAutoUpdate, colors = SwitchDefaults.colors(checkedTrackColor = Palette.Green))
        }
        if (onDonate != null) {
            Spacer(Modifier.height(14.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Support StatusClear", fontWeight = FontWeight.Medium)
                    Text("Free, no ads. Donations keep it running.", color = Palette.Muted, fontSize = 13.sp)
                }
                TextButton(onClick = onDonate) { Text("Donate", color = Palette.Green, fontWeight = FontWeight.SemiBold) }
            }
        }
    }
}

// ---------------------------------------------------------------- donate

/** Why people should chip in, in the maker's words. Shown on the home card. */
const val DONATE_WHY =
    "StatusClear is free, with no ads and no payment wall, and it stays that way. " +
        "Donations keep HD+ running: the server and the WhatsApp number that sends your videos. " +
        "Every gift, big or small, helps keep it working for everyone."

@Composable
fun SupportCard(onDonate: () -> Unit) {
    SectionCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier.size(34.dp).clip(RoundedCornerShape(10.dp)).background(Palette.GreenDim),
                contentAlignment = Alignment.Center
            ) { Icon(Icons.Filled.Favorite, null, tint = Palette.Green, modifier = Modifier.size(18.dp)) }
            Spacer(Modifier.width(12.dp))
            Text("Keep StatusClear free", fontWeight = FontWeight.Bold, fontSize = 17.sp)
        }
        Spacer(Modifier.height(10.dp))
        Text(DONATE_WHY, color = Palette.Muted, fontSize = 13.sp, lineHeight = 18.sp)
        Spacer(Modifier.height(12.dp))
        GreenButton("Support StatusClear", onDonate)
    }
}

/** The one-time ask, after the person's 5th Status. */
@Composable
fun DonateNudge(onDonate: () -> Unit, onDismiss: () -> Unit) {
    SectionCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Filled.Favorite, null, tint = Palette.Green, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(10.dp))
            Text("Enjoying StatusClear?", fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
        }
        Spacer(Modifier.height(6.dp))
        Text(
            "It's free and has no ads because people chip in. If it helped you, a small donation keeps it going.",
            color = Palette.Muted, fontSize = 13.sp, lineHeight = 18.sp
        )
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            GreenButton("Donate", onDonate)
            TextButton(onClick = onDismiss) { Text("Not now", color = Palette.Muted) }
        }
    }
}

// ---------------------------------------------------------------- done (HD+)

@Composable
fun HdDeliveredCard(clips: Int, onOpenChat: () -> Unit) {
    SectionCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Filled.CheckCircle, null, tint = Palette.Green, modifier = Modifier.size(22.dp))
            Spacer(Modifier.width(10.dp))
            Column {
                Text("Sent to your WhatsApp", fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                Text(if (clips > 1) "$clips HD+ clips in the StatusClear chat" else "In the StatusClear chat, in full HD", color = Palette.Muted, fontSize = 13.sp)
            }
        }
        Spacer(Modifier.height(12.dp))
        ForwardSteps(clips)
        Spacer(Modifier.height(12.dp))
        GreenButton("Open chat", onOpenChat)
    }
}

/**
 * How to post an HD+ clip. Forwarding reuses the file WhatsApp already has, so it reaches
 * Status untouched (measured: byte-for-byte the same 1080x1920 file). Saving it and sharing
 * it again from the Gallery would be compressed like any phone upload.
 */
@Composable
fun ForwardSteps(clips: Int) {
    val steps = listOf(
        "Open the StatusClear chat",
        if (clips > 1) "Long-press the first clip, then tap the others in order" else "Long-press the video",
        "Tap Forward ↪, choose My status, then Send"
    )
    steps.forEachIndexed { i, step ->
        Row(Modifier.padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier.size(22.dp).clip(RoundedCornerShape(11.dp)).background(Palette.CardHi),
                contentAlignment = Alignment.Center
            ) { Text("${i + 1}", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Palette.Green) }
            Spacer(Modifier.width(10.dp))
            Text(step, fontSize = 14.sp, color = Palette.Text)
        }
    }
    Spacer(Modifier.height(6.dp))
    Text(
        "Forward it, don't save and re-share: forwarding keeps the full HD quality.",
        fontSize = 12.sp, color = Palette.Muted, lineHeight = 16.sp
    )
}

@Composable
fun HdFailedCard(message: String, onRetry: () -> Unit, onOffline: () -> Unit) {
    SectionCard {
        Row(verticalAlignment = Alignment.Top) {
            Icon(Icons.Filled.ErrorOutline, null, tint = Palette.Danger, modifier = Modifier.size(22.dp))
            Spacer(Modifier.width(10.dp))
            Column {
                Text("HD+ couldn't send it", fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                Text(message, color = Palette.Muted, fontSize = 13.sp, lineHeight = 18.sp)
            }
        }
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            GreenButton("Try again", onRetry)
            OutlinedButton(onClick = onOffline) { Text("Make offline version", color = Palette.Text) }
        }
    }
}
