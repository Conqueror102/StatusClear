package com.example.statusclear

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.net.Uri
import androidx.compose.foundation.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.outlined.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.sp
import androidx.activity.compose.BackHandler
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

data class Edits(
    val startMs: Long = 0,
    val endMs: Long? = null,
    val music: Uri? = null,
    val musicName: String = "",
    val text: String = "",
    val placement: Int = 1,
    val caption: String = ""
) {
    fun overlay(width: Int, height: Int): Bitmap {
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            typeface = Typeface.DEFAULT_BOLD
            textSize = width * 0.067f
            textAlign = Paint.Align.CENTER
        }
        val label = text.trim()
        val maxWidth = width * 0.88f
        val measured = paint.measureText(label)
        if (measured > maxWidth) paint.textSize *= maxWidth / measured
        val x = width / 2f
        val y = height * (0.18f + placement * 0.32f) - (paint.ascent() + paint.descent()) / 2
        val canvas = Canvas(bitmap)
        paint.color = android.graphics.Color.BLACK
        paint.strokeWidth = paint.textSize * 0.12f
        paint.strokeJoin = Paint.Join.ROUND
        paint.style = Paint.Style.STROKE
        canvas.drawText(label, x, y, paint)
        paint.color = android.graphics.Color.WHITE
        paint.style = Paint.Style.FILL
        canvas.drawText(label, x, y, paint)
        return bitmap
    }
}

internal val Mint = Color(0xFF54EDAB)
internal val StudioBg = Color(0xFF0C0E11)

private enum class Tool(val label: String, val icon: ImageVector) {
    Trim("Trim", Icons.Outlined.ContentCut),
    Music("Music", Icons.Outlined.MusicNote),
    Text("Text", Icons.Outlined.Title),
    Frame("Frame", Icons.Outlined.Crop),
    Caption("Caption", Icons.Outlined.ChatBubbleOutline)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun Editor(ready: Screen.Ready, vm: StatusViewModel, connected: Boolean) {
    val context = LocalContext.current
    val focus = LocalFocusManager.current
    val edits = ready.edits
    val video = ready.info.isVideo
    val tools = Tool.entries.filter { it != Tool.Trim || (video && ready.info.durationMs > 1000) }
    var tool by remember(ready.uri) { mutableStateOf(if (video) tools.first() else Tool.Text) }
    var review by remember { mutableStateOf(false) }
    var resetting by remember { mutableStateOf(false) }
    val player = rememberPreview(ready)
    val musicPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            val name = runCatching {
                context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                    ?.use { if (it.moveToFirst()) it.getString(0) else null }
            }.getOrNull()
            vm.edit(edits.copy(music = uri, musicName = name ?: "Selected audio"))
        }
    }
    val active = setOfNotNull(
        Tool.Music.takeIf { edits.music != null },
        Tool.Text.takeIf { edits.text.isNotBlank() },
        Tool.Caption.takeIf { edits.caption.isNotBlank() },
        Tool.Trim.takeIf { edits.startMs > 0 || (edits.endMs ?: ready.info.durationMs) < ready.info.durationMs },
        Tool.Frame.takeIf { ready.fill || ready.zoomText }
    )
    Column(Modifier.fillMaxSize().background(StudioBg).imePadding()) {
        Box(Modifier.fillMaxWidth().height(60.dp).padding(horizontal = 14.dp), contentAlignment = Alignment.Center) {
            FilledTonalIconButton(onClick = vm::reset, modifier = Modifier.align(Alignment.CenterStart)) {
                Icon(Icons.Outlined.Close, "Close editor")
            }
            Text(if (video) "Edit video" else "Edit photo", fontWeight = FontWeight.SemiBold)
            Button(
                onClick = { focus.clearFocus(); player.pause(); review = true },
                modifier = Modifier.align(Alignment.CenterEnd),
                contentPadding = PaddingValues(horizontal = 16.dp),
                colors = ButtonDefaults.buttonColors(containerColor = Mint, contentColor = StudioBg)
            ) {
                Text("Next")
                Spacer(Modifier.width(6.dp))
                Icon(Icons.AutoMirrored.Outlined.ArrowForward, null, Modifier.size(16.dp))
            }
        }
        PreviewStage(Modifier.weight(1f).fillMaxWidth(), ready, player)
        Box(Modifier.fillMaxWidth().height(54.dp).padding(horizontal = 18.dp), contentAlignment = Alignment.Center) {
            val elapsed = (player.position - edits.startMs).coerceAtLeast(0L)
            val length = if (video) ready.selectedInfo.durationMs else 5000L
            Text(formatDuration(elapsed) + " / " + formatDuration(length),
                Modifier.align(Alignment.CenterStart), color = Color.LightGray, fontSize = 12.sp)
            FilledIconButton(onClick = { player.toggle(ready) },
                colors = IconButtonDefaults.filledIconButtonColors(containerColor = Color.White, contentColor = StudioBg)) {
                Icon(if (player.playing) Icons.Outlined.Pause else Icons.Outlined.PlayArrow, "Play or pause")
            }
            TextButton(onClick = { resetting = true }, enabled = active.isNotEmpty(), modifier = Modifier.align(Alignment.CenterEnd)) {
                Icon(Icons.Outlined.Refresh, null, Modifier.size(17.dp))
                Text(" Reset", fontSize = 13.sp)
            }
        }
        Column(
            Modifier.fillMaxWidth().heightIn(min = 114.dp).padding(horizontal = 18.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterVertically)
        ) {
            when (tool) {
                Tool.Trim -> TrimStrip(ready, player, vm::edit)
                Tool.Music -> {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        OutlinedButton(onClick = { player.pause(); musicPicker.launch(arrayOf("audio/*")) },
                            modifier = Modifier.weight(1f).height(48.dp)) {
                            Icon(Icons.Outlined.MusicNote, null, tint = Mint)
                            Spacer(Modifier.width(6.dp))
                            Text(edits.musicName.ifBlank { "Choose music from device" }, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        if (edits.music != null) IconButton(onClick = {
                            player.pause()
                            vm.edit(edits.copy(music = null, musicName = ""))
                        }) { Icon(Icons.Outlined.Close, "Remove music") }
                    }
                    Text("Replaces the original sound. Short tracks end in silence.", color = Palette.Muted, fontSize = 12.sp)
                }
                Tool.Text -> {
                    OutlinedTextField(
                        value = edits.text, onValueChange = { if (it.length <= 48) vm.edit(edits.copy(text = it)) },
                        singleLine = true, placeholder = { Text("Write on your clip") },
                        modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(16.dp)
                    )
                    Options(listOf("Top", "Center", "Bottom"), edits.placement) { vm.edit(edits.copy(placement = it)) }
                }
                Tool.Frame -> {
                    Options(listOf("Fit original", "Fill screen"), if (ready.fill) 1 else 0) { vm.setFill(it == 1) }
                    if (!video) Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Zoom into screenshot text", Modifier.weight(1f), fontSize = 13.sp)
                        Switch(checked = ready.zoomText, onCheckedChange = vm::setZoomText)
                    } else Text(if (ready.fill) "Fills the screen by cropping the edges." else "Keeps the entire picture in the frame.",
                        color = Palette.Muted, fontSize = 13.sp)
                }
                Tool.Caption -> OutlinedTextField(
                    value = edits.caption, onValueChange = { if (it.length <= 500) vm.edit(edits.copy(caption = it)) },
                    placeholder = { Text("Write a WhatsApp caption…") }, modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(16.dp), maxLines = 3,
                    supportingText = { Text("Attached to the first clip · ${edits.caption.length}/500") }
                )
            }
        }
        Row(Modifier.fillMaxWidth().background(Color(0xFF16191E)).padding(10.dp)) {
            tools.forEach { item ->
                val selected = tool == item
                val tint = if (selected) Mint else Color(0xFFC3C9D1)
                Column(
                    Modifier.weight(1f).clip(RoundedCornerShape(16.dp))
                        .background(if (selected) Color(0xFF16382F) else Color.Transparent)
                        .clickable { focus.clearFocus(); tool = item }.padding(vertical = 10.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Box(Modifier.width(36.dp), contentAlignment = Alignment.Center) {
                        Icon(item.icon, null, tint = tint)
                        if (item in active) Spacer(Modifier.align(Alignment.TopEnd).size(5.dp).background(Mint, RoundedCornerShape(50)))
                    }
                    Text(item.label, color = tint, fontSize = 12.sp, maxLines = 1)
                }
            }
        }
    }
    if (resetting) AlertDialog(
        onDismissRequest = { resetting = false }, title = { Text("Reset all edits?") },
        confirmButton = { TextButton(onClick = {
            player.seek(0)
            vm.edit(Edits())
            vm.setZoomText(false)
            vm.setFill(false)
            resetting = false
        }) { Text("Reset") } },
        dismissButton = { TextButton(onClick = { resetting = false }) { Text("Cancel") } }
    )
    if (review) ModalBottomSheet(onDismissRequest = { review = false }, containerColor = Palette.Card) {
        Column(Modifier.padding(horizontal = 22.dp).verticalScroll(rememberScrollState()).padding(bottom = 26.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text("Ready to share?", fontSize = 22.sp, fontWeight = FontWeight.Bold)
            val count = ready.selectedInfo.partCount
            Text(if (count == 1) "1 HD clip" else "$count HD clips", fontWeight = FontWeight.Medium)
            if (edits.caption.isNotBlank()) Text(edits.caption, maxLines = 4, overflow = TextOverflow.Ellipsis)
            if (connected) Row(verticalAlignment = Alignment.CenterVertically) {
                Text("Request in WhatsApp with HD+", Modifier.weight(1f))
                Switch(checked = ready.hdPlus, onCheckedChange = vm::setHdPlus)
            }
            Text(if (ready.hdPlus) "Only the finished clips and caption are uploaded. Send the video ID from your linked account within 15 minutes."
                else "Save to your gallery, then share directly to WhatsApp.", color = Color.LightGray, fontSize = 14.sp)
            Button(onClick = { review = false; vm.start() }, modifier = Modifier.fillMaxWidth().height(50.dp),
                colors = ButtonDefaults.buttonColors(containerColor = Mint, contentColor = StudioBg)) {
                Text(if (ready.hdPlus) "Prepare HD+ request" else "Save to gallery")
            }
        }
    }
}

@Composable
private fun Options(labels: List<String>, selected: Int, choose: (Int) -> Unit) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        labels.forEachIndexed { i, label ->
            val on = selected == i
            Box(Modifier.weight(1f).height(40.dp).clip(RoundedCornerShape(12.dp))
                .background(if (on) Mint else Palette.CardHi).clickable { choose(i) }, contentAlignment = Alignment.Center) {
                Text(label, color = if (on) StudioBg else Color.White, fontSize = 13.sp, fontWeight = FontWeight.Medium)
            }
        }
    }
}
