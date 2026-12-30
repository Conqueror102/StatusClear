package com.example.statusclear

import android.app.Application
import android.graphics.Bitmap
import android.net.Uri
import android.util.Log
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

/** One finished clip, plus where it was saved in the Gallery. */
data class Clip(
    val result: Transcoder.PartResult,
    val galleryUri: Uri?,
    val thumbnail: Bitmap?,
    val caption: String = ""
)

sealed interface Screen {
    data object Home : Screen
    data object Loading : Screen
    data class Ready(
        val uri: Uri,
        val info: Transcoder.SourceInfo,
        val thumbnail: Bitmap?,
        val zoomText: Boolean = false,
        /** Landscape / non-9:16 only: crop to fill the screen instead of black bars. */
        val fill: Boolean = false,
        /** Send through HD+ (only offered when WhatsApp is connected). */
        val hdPlus: Boolean = false,
        val edits: Edits = Edits()
    ) : Screen {
        val selectedInfo get() = if (info.isVideo) info.copy(
            durationMs = (edits.endMs ?: info.durationMs) - edits.startMs
        ) else info
    }
    data class Working(
        val ready: Ready,
        val progress: Float = 0f,
        val part: Int = 1,
        val parts: Int = 1,
        val cancelling: Boolean = false,
        /** Set while sending to WhatsApp (HD+); null while encoding. */
        val stage: String? = null
    ) : Screen
    data class Done(
        val ready: Ready,
        val clips: List<Clip>,
        /** HD+: what was delivered to the WhatsApp chat. */
        val delivery: HdPlus.Delivery? = null,
        /** HD+: the clips were made but couldn't be sent. */
        val hdError: String? = null
    ) : Screen {
        val allSaved get() = clips.all { it.galleryUri != null }
    }
}

data class UiState(
    val screen: Screen = Screen.Home,
    /** Shown as a dismissable banner; does not replace the current screen. */
    val error: String? = null
)

class StatusViewModel(app: Application) : AndroidViewModel(app) {
    private val _state = MutableStateFlow(UiState())
    val state: StateFlow<UiState> = _state

    private val cancelFlag = AtomicBoolean(false)
    private var job: Job? = null

    /** [isVideo] null = work it out from the file's type. */
    fun pick(uri: Uri, isVideo: Boolean?) {
        if (_state.value.screen is Screen.Working) return
        val ctx = getApplication<Application>()
        _state.value = UiState(Screen.Loading)
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    val video = isVideo ?: Transcoder.isVideoUri(ctx, uri)
                        ?: throw IllegalArgumentException("That file isn't a video or a photo.")
                    val info = Transcoder.probeSource(ctx, uri, video)
                    Screen.Ready(uri, info, Transcoder.loadThumbnail(ctx, uri, video), fill = Prefs.fill(ctx), hdPlus = HdPlus.isOn(ctx))
                }
            }
            result
                .onSuccess { _state.value = UiState(it) }
                .onFailure { e ->
                    Log.w("StatusClear", "pick failed", e)
                    _state.value = UiState(Screen.Home, friendly(e, "We couldn't open that file."))
                }
        }
    }

    fun edit(edits: Edits) = _state.update { state ->
        val ready = state.screen as? Screen.Ready ?: return@update state
        state.copy(screen = ready.copy(edits = edits))
    }

    fun setZoomText(on: Boolean) = _state.update { s ->
        val r = s.screen as? Screen.Ready ?: return@update s
        s.copy(screen = r.copy(zoomText = on))
    }

    fun setFill(on: Boolean) = _state.update { s ->
        val r = s.screen as? Screen.Ready ?: return@update s
        s.copy(screen = r.copy(fill = on))
    }

    fun setHdPlus(on: Boolean) = _state.update { s ->
        val r = s.screen as? Screen.Ready ?: return@update s
        HdPlus.setEnabled(getApplication(), on)
        s.copy(screen = r.copy(hdPlus = on))
    }

    /** Re-reads settings that may have changed on the Home screen (HD+ connected, part length). */
    fun refreshReady() = _state.update { s ->
        val r = s.screen as? Screen.Ready ?: return@update s
        val ctx = getApplication<Application>()
        s.copy(screen = r.copy(hdPlus = HdPlus.isOn(ctx), info = r.info.copy()))
    }

    fun dismissError() = _state.update { it.copy(error = null) }

    fun reset() {
        if (_state.value.screen is Screen.Working) return
        _state.value = UiState()
    }

    fun backToReady() = _state.update { s ->
        when (val sc = s.screen) {
            is Screen.Done -> s.copy(screen = sc.ready)
            else -> s
        }
    }

    fun cancel() {
        cancelFlag.set(true)
        _state.update { s ->
            val w = s.screen as? Screen.Working ?: return@update s
            s.copy(screen = w.copy(cancelling = true))
        }
    }

    fun start() {
        val ready = _state.value.screen as? Screen.Ready ?: return
        val ctx = getApplication<Application>()
        cancelFlag.set(false)
        _state.value = UiState(Screen.Working(ready, parts = ready.selectedInfo.partCount))
        job = viewModelScope.launch {
            if (Transcoder.needsFraming(ready.info.width, ready.info.height)) Prefs.setFill(ctx, ready.fill)
            val outcome = withContext(Dispatchers.Default) {
                runCatching {
                    makeStatusClips(ctx, ready, cancelFlag::get, quality(ready)) { p, part, total ->
                        _state.update { s ->
                            val w = s.screen as? Screen.Working ?: return@update s
                            s.copy(screen = w.copy(progress = p, part = part, parts = total))
                        }
                    }
                }
            }
            outcome
                .onSuccess { clips ->
                    if (ready.hdPlus) deliver(ready, clips)
                    else { Donate.recordSuccess(ctx); _state.value = UiState(Screen.Done(ready, clips)) }
                }
                .onFailure { e ->
                    if (e is Transcoder.CancelledException) {
                        _state.value = UiState(ready)
                    } else {
                        Log.e("StatusClear", "encode failed", e)
                        _state.value = UiState(ready, friendly(e, "Something went wrong while preparing your Status."))
                    }
                }
        }
    }

    private fun quality(r: Screen.Ready) = if (r.hdPlus) Transcoder.Quality.HD_PLUS else Transcoder.Quality.OFFLINE

    /** HD+: send the finished clips to the WhatsApp chat. */
    private suspend fun deliver(ready: Screen.Ready, clips: List<Clip>) {
        val ctx = getApplication<Application>()
        _state.value = UiState(Screen.Working(ready, progress = 0f, parts = clips.size, stage = "Uploading to StatusClear"))
        val result = withContext(Dispatchers.IO) {
            runCatching {
                HdPlus.deliver(ctx, clips.map { it.result.file }, cancelFlag::get, ready.edits.caption) { p, label ->
                    _state.update { s ->
                        val w = s.screen as? Screen.Working ?: return@update s
                        s.copy(screen = w.copy(progress = p, stage = label))
                    }
                }
            }
        }
        result
            .onSuccess { Donate.recordSuccess(ctx); _state.value = UiState(Screen.Done(ready, clips, delivery = it)) }
            .onFailure { e ->
                if (e is Transcoder.CancelledException) _state.value = UiState(ready)
                else _state.value = UiState(Screen.Done(ready, clips, hdError = friendlyError(e, "Couldn't send it through HD+.")))
            }
    }

    /** HD+ send failed: try sending the same clips again. */
    fun retryDeliver() {
        val done = _state.value.screen as? Screen.Done ?: return
        cancelFlag.set(false)
        job = viewModelScope.launch { deliver(done.ready, done.clips) }
    }

    /** HD+ unavailable: make the offline (Status-safe) version of the same video. */
    fun makeOffline() {
        val done = _state.value.screen as? Screen.Done ?: return
        _state.value = UiState(done.ready.copy(hdPlus = false))
        start()
    }

    fun retrySave() {
        val done = _state.value.screen as? Screen.Done ?: return
        val ctx = getApplication<Application>()
        viewModelScope.launch {
            val updated = withContext(Dispatchers.IO) {
                done.clips.map { c ->
                    if (c.galleryUri != null || !c.result.file.exists()) c
                    else c.copy(galleryUri = runCatching { Transcoder.saveToMediaStore(ctx, c.result.file, c.result.file.name) }.getOrNull())
                }
            }
            val next = done.copy(clips = updated)
            _state.value = UiState(next, if (next.allSaved) null else "Couldn't save to your Gallery. Check that your phone has free space.")
        }
    }

    private fun friendly(e: Throwable, fallback: String) = friendlyError(e, fallback)
}

/**
 * The whole pipeline: encode [ready] into Status-safe clips, save each to the Gallery.
 * Used by the app and by the quick share sheet. [onProgress] gets (0..1, part, parts).
 */
internal fun makeStatusClips(
    ctx: android.content.Context,
    ready: Screen.Ready,
    isCancelled: () -> Boolean,
    quality: Transcoder.Quality = Transcoder.Quality.OFFLINE,
    onProgress: (Float, Int, Int) -> Unit
): List<Clip> {
    val outDir = File(ctx.getExternalFilesDir(null), Transcoder.SAVE_FOLDER).apply { mkdirs() }
    val base = ready.info.name.substringBeforeLast('.').ifBlank { "status" }
        .replace(Regex("[^A-Za-z0-9._-]+"), "_").take(40) +
        if (quality == Transcoder.Quality.HD_PLUS) "-hd" else ""
    val parts = if (ready.info.isVideo) {
        Transcoder.transcodeVideo(ctx, ready.uri, ready.fill, outDir, base, isCancelled, quality, ready.edits, onProgress)
    } else {
        listOf(Transcoder.transcodeImage(ctx, ready.uri, ready.zoomText, ready.fill, outDir, base, isCancelled, quality, ready.edits) { p -> onProgress(p, 1, 1) })
    }
    check(parts.isNotEmpty()) { "No clips were made." }
    return parts.map { part ->
        Clip(
            part,
            runCatching { Transcoder.saveToMediaStore(ctx, part.file, part.file.name) }.getOrNull(),
            Transcoder.loadFileThumbnail(part.file),
            if (part.index == 1) ready.edits.caption else ""
        )
    }
}

/** Turns a technical failure into something a person can act on. */
internal fun friendlyError(e: Throwable, fallback: String): String {
    val msg = e.message.orEmpty()
    return when {
        e is HdPlus.HdError -> msg
        e is IllegalArgumentException && msg.isNotBlank() -> msg
        msg.contains("Encoder failed", true) -> "This file couldn't be converted. Try another video or photo."
        e is OutOfMemoryError -> "This file is too large for your phone's memory."
        e is SecurityException || e is java.io.FileNotFoundException ->
            "StatusClear wasn't allowed to open that file. Share it again from your Gallery."
        else -> fallback
    }
}
