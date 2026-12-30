package com.example.statusclear

import android.content.Context
import android.graphics.Bitmap
import android.graphics.SurfaceTexture
import android.media.MediaMetadataRetriever
import android.media.MediaPlayer
import android.net.Uri
import android.os.SystemClock
import android.view.Surface
import android.view.TextureView
import android.widget.Toast
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.Lifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlin.math.abs

internal class EditorPlayer(private val context: Context) {
    var video: MediaPlayer? = null
    var song: MediaPlayer? = null
    var playing by mutableStateOf(false)
    var position by mutableLongStateOf(0L)
    var started = 0L
    var surface: Surface? = null
    var rendered by mutableStateOf(false)

    fun load(uri: Uri, visual: Boolean): MediaPlayer {
        val player = MediaPlayer()
        fun failed() {
            if (visual) video = null else song = null
            pause()
            Toast.makeText(context, "Cannot preview this file on this phone.", Toast.LENGTH_SHORT).show()
        }
        try {
            player.setOnErrorListener { _, _, _ -> failed(); true }
            player.setOnPreparedListener {
                if (visual) {
                    video = it
                    it.setSurface(surface)
                    it.seekTo(position, MediaPlayer.SEEK_CLOSEST)
                } else song = it
            }
            player.setDataSource(context, uri)
            player.prepareAsync()
        } catch (_: Exception) { failed() }
        return player
    }

    fun pause() {
        playing = false
        if (video?.isPlaying == true) video?.pause()
        if (song?.isPlaying == true) song?.pause()
    }

    fun seek(time: Long) {
        pause()
        position = time
        video?.seekTo(time, MediaPlayer.SEEK_CLOSEST)
    }

    fun toggle(ready: Screen.Ready) {
        if (playing) return pause()
        val start = ready.edits.startMs
        val end = if (ready.info.isVideo) ready.edits.endMs ?: ready.info.durationMs else 5000L
        if (position < start || position >= end - 150) seek(start)
        if (ready.info.isVideo && video == null || ready.edits.music != null && song == null) return
        val volume = if (ready.edits.music == null) 1f else 0f
        video?.setVolume(volume, volume)
        video?.start()
        song?.let {
            if (position - start < it.duration) {
                it.seekTo(position - start, MediaPlayer.SEEK_CLOSEST)
                it.start()
            }
        }
        started = SystemClock.elapsedRealtime() - position
        playing = true
    }
}

@Composable
internal fun rememberPreview(ready: Screen.Ready): EditorPlayer {
    val context = LocalContext.current
    val player = remember(ready.uri) { EditorPlayer(context) }
    DisposableEffect(player) {
        val video = if (ready.info.isVideo) player.load(ready.uri, true) else null
        onDispose {
            player.video = null
            video?.release()
        }
    }
    DisposableEffect(player, ready.edits.music) {
        val song = ready.edits.music?.let { player.load(it, false) }
        onDispose {
            player.song = null
            song?.release()
        }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { player.pause() }
    LaunchedEffect(player, player.playing) {
        val end = if (ready.info.isVideo) ready.edits.endMs ?: ready.info.durationMs else 5000L
        while (player.playing) {
            delay(40)
            if (!player.playing) break
            player.position = player.video?.currentPosition?.toLong() ?: (SystemClock.elapsedRealtime() - player.started)
            if (player.position >= end || player.video?.isPlaying == false) player.seek(ready.edits.startMs)
        }
    }
    return player
}

@Composable
internal fun PreviewStage(modifier: Modifier, ready: Screen.Ready, player: EditorPlayer) {
    val image = remember(ready.thumbnail, ready.zoomText) {
        val src = ready.thumbnail
        if (src != null && ready.zoomText && !ready.info.isVideo) {
            val crop = Transcoder.cropRect(src.width, src.height)
            Bitmap.createBitmap(src, crop.left, crop.top, crop.width(), crop.height())
        } else src
    }
    Box(modifier, contentAlignment = Alignment.Center) {
        val shape = RoundedCornerShape(16.dp)
        BoxWithConstraints(Modifier.aspectRatio(9f / 16f, matchHeightConstraintsFirst = true)
            .clip(shape).background(Color.Black).border(1.dp, Palette.Line, shape)
            .clickable { player.toggle(ready) }, contentAlignment = Alignment.Center) {
            if (image != null && !player.rendered) {
                Image(image.asImageBitmap(), null, Modifier.fillMaxSize(),
                    contentScale = if (ready.fill) ContentScale.Crop else ContentScale.Fit)
            }
            if (ready.info.isVideo) {
                val aspect = ready.info.width.toFloat() / ready.info.height.coerceAtLeast(1)
                val byWidth = (aspect > 9f / 16f) != ready.fill
                val w = if (byWidth) maxWidth else maxHeight * aspect
                val h = if (byWidth) maxWidth / aspect else maxHeight
                AndroidView(modifier = Modifier.requiredSize(w, h), factory = { ctx ->
                    TextureView(ctx).apply {
                        isOpaque = false
                        surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                            override fun onSurfaceTextureAvailable(texture: SurfaceTexture, width: Int, height: Int) {
                                player.surface = Surface(texture)
                                player.video?.setSurface(player.surface)
                                player.video?.seekTo(player.position, MediaPlayer.SEEK_CLOSEST)
                            }
                            override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, width: Int, height: Int) {}
                            override fun onSurfaceTextureUpdated(texture: SurfaceTexture) { player.rendered = true }
                            override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean {
                                player.video?.setSurface(null)
                                player.surface?.release()
                                player.surface = null
                                player.rendered = false
                                return true
                            }
                        }
                    }
                })
            }
            val edits = ready.edits
            if (edits.text.isNotBlank()) {
                val title = remember(edits.text, edits.placement) { edits.overlay(540, 960) }
                Image(title.asImageBitmap(), edits.text, Modifier.fillMaxSize())
            }
        }
    }
}

@Composable
internal fun TrimStrip(ready: Screen.Ready, player: EditorPlayer, onEdit: (Edits) -> Unit) {
    val ctx = LocalContext.current
    val duration = ready.info.durationMs
    val edits = ready.edits
    val current by rememberUpdatedState(edits)
    val end = edits.endMs ?: duration
    val frames = remember(ready.uri) { mutableStateListOf<Bitmap?>() }
    LaunchedEffect(ready.uri) {
        val retriever = MediaMetadataRetriever()
        try {
            withContext(Dispatchers.IO) { retriever.setDataSource(ctx, ready.uri) }
            repeat(10) { i ->
                val frame = withContext(Dispatchers.IO) {
                    retriever.getScaledFrameAtTime((2 * i + 1) * duration * 50L,
                        MediaMetadataRetriever.OPTION_CLOSEST, 160, 160)
                }
                frames.add(frame)
            }
        } catch (_: RuntimeException) {
            // Some providers only support the original thumbnail.
        } finally { retriever.release() }
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text("%.1fs".format(edits.startMs / 1000.0), fontSize = 12.sp, color = Color.LightGray)
        Text("%.1fs selected".format((end - edits.startMs) / 1000.0), color = Mint, fontSize = 12.sp)
        Text("%.1fs".format(end / 1000.0), fontSize = 12.sp, color = Color.LightGray)
    }
    BoxWithConstraints(Modifier.fillMaxWidth().height(58.dp).clip(RoundedCornerShape(10.dp))
        .background(Palette.CardHi).pointerInput(ready.uri) {
            awaitEachGesture {
                val down = awaitFirstDown()
                down.consume()
                val grip = 16.dp.toPx()
                val available = size.width - 2 * grip
                val left = abs(down.position.x - available * current.startMs / duration - grip / 2)
                val right = abs(down.position.x - available * (current.endMs ?: duration) / duration - 1.5f * grip)
                val scrub = minOf(left, right) > 22.dp.toPx()
                val fromStart = left < right
                var touch = down
                do {
                    val x = touch.position.x
                    val last = current.endMs ?: duration
                    if (scrub) {
                        player.seek((duration * x / size.width).toLong().coerceIn(current.startMs, last - 40))
                    } else if (fromStart) {
                        val value = ((x - grip / 2) / available * duration).toLong().coerceIn(0L, last - 1000)
                        onEdit(current.copy(startMs = value))
                        player.seek(value)
                    } else {
                        val value = ((x - 1.5f * grip) / available * duration).toLong().coerceIn(current.startMs + 1000, duration)
                        onEdit(current.copy(endMs = value))
                        player.seek(value - 80)
                    }
                    touch = awaitPointerEvent().changes.first()
                    touch.consume()
                } while (touch.pressed)
            }
        }) {
        Row(Modifier.fillMaxSize()) {
            repeat(10) { i ->
                val frame = frames.getOrNull(i) ?: ready.thumbnail
                if (frame != null) Image(frame.asImageBitmap(), null, Modifier.weight(1f).fillMaxHeight(), contentScale = ContentScale.Crop)
            }
        }
        val track = maxWidth - 32.dp
        val left = track * (edits.startMs.toFloat() / duration)
        val right = track * ((duration - end).toFloat() / duration)
        Spacer(Modifier.width(left).fillMaxHeight().background(Color.Black.copy(alpha = .65f)))
        Spacer(Modifier.align(Alignment.CenterEnd).width(right).fillMaxHeight().background(Color.Black.copy(alpha = .65f)))
        Row(Modifier.padding(start = left, end = right).fillMaxSize().clip(RoundedCornerShape(9.dp))
            .border(2.dp, Mint, RoundedCornerShape(9.dp)), horizontalArrangement = Arrangement.SpaceBetween) {
            repeat(2) {
                Box(Modifier.width(16.dp).fillMaxHeight().background(Mint), contentAlignment = Alignment.Center) {
                    Spacer(Modifier.size(3.dp, 20.dp).background(StudioBg, RoundedCornerShape(2.dp)))
                }
            }
        }
        Spacer(Modifier.offset(x = maxWidth * (player.position.toFloat() / duration)).width(2.dp).fillMaxHeight().background(Color.White))
    }
}
