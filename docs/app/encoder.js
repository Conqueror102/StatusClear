// StatusClear for iPhone: makes HD+ clips in the browser, like the Android app's HD_PLUS quality.
//
// Videos: portrait 1080x1920, H.264 targeting up to 6 Mbps (hardware encoder through WebCodecs),
// at most 30 fps, AAC 128 kbps stereo, split into parts of `partSeconds`.
// Photos: a 5-second 1080x1920 clip with optional music.
//
// The clips go to the StatusClear HD+ server, which sends them to the person's WhatsApp
// chat. Forwarding them from there to My status keeps them untouched, because WhatsApp
// reuses the file it already has instead of compressing a new upload.
import {
    ALL_FORMATS, BlobSource, BufferTarget, CanvasSource, Conversion, Input, Mp4OutputFormat,
    Output, Quality, canEncodeAudio, canEncodeVideo
} from 'mediabunny'

export const OUT_W = 1080
export const OUT_H = 1920
// Match Android HD_PLUS and leave room under Render's 64 MiB upload ceiling.
const VIDEO_BPS = 6_000_000
const LIMIT_BPS = 6_500_000
const MAX_PART_BYTES = 60 * 1024 * 1024
const PHOTO_BPS = 2_500_000
const AUDIO_BPS = 128_000
const PHOTO_SECONDS = 5
const MAX_FPS = 30

export class CancelledError extends Error {
    constructor() { super('Cancelled') }
}

/** Missing features on this phone, or null when it can make HD clips. */
export async function unsupportedReason() {
    if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
        return 'This browser can\'t make HD video. Update your iPhone to iOS 16.4 or newer and open StatusClear in Safari.'
    }
    const ok = await canEncodeVideo('avc', { width: OUT_W, height: OUT_H, bitrate: VIDEO_BPS }).catch(() => false)
    return ok ? null : 'This phone can\'t encode full-HD H.264 video in the browser.'
}

let aacReady = null
/** Safari's WebCodecs may lack AAC encoding; load the small WASM encoder only when needed. */
function ensureAac() {
    aacReady ??= (async () => {
        if (await canEncodeAudio('aac', { numberOfChannels: 2, sampleRate: 44100, bitrate: AUDIO_BPS }).catch(() => false)) return
        const { registerAacEncoder } = await import('./vendor/mediabunny-aac-encoder.min.mjs')
        registerAacEncoder()
    })()
    return aacReady
}

/** Reads what the picker gave us. */
export async function inspect(file) {
    if (file.type.startsWith('image/')) {
        const bmp = await createImageBitmap(file)
        const info = { kind: 'photo', width: bmp.width, height: bmp.height, seconds: PHOTO_SECONDS, parts: 1 }
        bmp.close()
        return info
    }
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS })
    try {
        const track = await input.getPrimaryVideoTrack()
        if (!track) throw new Error('This file has no video in it.')
        const seconds = await input.computeDuration()
        // displayWidth/Height already include the phone's rotation.
        return { kind: 'video', width: track.displayWidth, height: track.displayHeight, seconds }
    } finally {
        input.dispose?.()
    }
}

/** Start times of each part; a last sliver under 0.5 s is dropped (same as Android). */
export function partStarts(seconds, partSeconds) {
    const starts = []
    for (let s = 0; s < seconds - 0.5; s += partSeconds) starts.push(s)
    return starts.length ? starts : [0]
}

/** True when the picture isn't already 9:16, so Fit / Fill matters. */
export const needsFraming = (w, h) => Math.abs(w / h - OUT_W / OUT_H) > 0.01

/**
 * Makes the Status clips. Returns [{ blob, seconds }].
 * onProgress(0..1 over everything, part index 1-based, part count).
 */
export async function makeClips(file, options) {
    const { fill, partSeconds, onProgress, isCancelled, edits } = options
    const music = edits.music ? new Input({ source: new BlobSource(edits.music), formats: ALL_FORMATS }) : null
    try {
        if (music) {
            await ensureAac()
            if (!await music.getPrimaryAudioTrack()) throw new Error('Choose a file with an audio track.')
        }
        return await encodeClips(file, options, music)
    } finally {
        music?.dispose()
    }
}

async function encodeClips(file, { fill, partSeconds, onProgress, isCancelled, edits }, music) {
    if (file.type.startsWith('image/')) {
        const blob = await photoClip(file, fill, edits, music, (p) => onProgress(p, 1, 1), isCancelled)
        return [{ blob, seconds: PHOTO_SECONDS }]
    }
    await ensureAac()
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS })
    try {
        const total = edits.end - edits.start
        const track = await input.getPrimaryVideoTrack()
        const stats = await track.computePacketStats(120).catch(() => null)
        const fps = stats?.averagePacketRate || 30
        const starts = partStarts(total, partSeconds)
        const clips = []
        for (let i = 0; i < starts.length; i++) {
            if (isCancelled()) throw new CancelledError()
            const start = starts[i]
            const end = Math.min(total, start + partSeconds)
            const report = (p) => onProgress((i + Math.min(p, 1)) / starts.length, i + 1, starts.length)
            // Reserve space for AAC and MP4 overhead before encoding a 90-second part.
            const seconds = end - start
            const maxBytes = Math.min(MAX_PART_BYTES, LIMIT_BPS * seconds / 8)
            const budget = maxBytes * 8 / seconds
            let bps = Math.min(VIDEO_BPS, Math.floor(budget - AUDIO_BPS - 160_000))
            let blob
            for (let attempt = 0; attempt < 3; attempt++) {
                blob = await encodePart(input, start, end, fill, fps, bps, attempt > 0, report, isCancelled, edits, music)
                if (blob.size <= maxBytes) break
                // First switch to constrained encoding at the same target. A bursty
                // variable-rate pass can badly overestimate the cut actually needed.
                if (attempt === 1) bps = Math.max(800_000, Math.floor(bps * maxBytes / blob.size * 0.95))
            }
            if (blob.size > maxBytes) throw new Error('This clip exceeded the HD+ limit. Choose a shorter clip length in Settings.')
            clips.push({ blob, seconds: end - start })
        }
        onProgress(1, starts.length, starts.length)
        return clips
    } finally {
        input.dispose?.()
    }
}

export function drawTitle(ctx, edits) {
    const text = edits.text.trim()
    if (!text) return
    ctx.save()
    ctx.font = 'bold 72px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.strokeStyle = '#000'
    ctx.fillStyle = '#fff'
    ctx.lineJoin = 'round'
    ctx.lineWidth = 8
    const y = OUT_H * (0.18 + 0.32 * edits.placement)
    ctx.strokeText(text, OUT_W / 2, y, OUT_W * 0.88)
    ctx.fillText(text, OUT_W / 2, y, OUT_W * 0.88)
    ctx.restore()
}

function titleProcessor(edits) {
    if (!edits.text.trim()) return undefined
    const canvas = new OffscreenCanvas(OUT_W, OUT_H)
    const ctx = canvas.getContext('2d')
    return sample => {
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, OUT_W, OUT_H)
        sample.draw(ctx, 0, 0, OUT_W, OUT_H)
        drawTitle(ctx, edits)
        return canvas
    }
}

const audioSettings = () => ({
    codec: 'aac', forceTranscode: true, numberOfChannels: 2, sampleRate: 44100,
    quality: new Quality({ bitrate: AUDIO_BPS })
})

// A separate input keeps the music timeline continuous when a trimmed video is split.
async function musicTrack(input, output, start, end) {
    if (!input || start >= await input.computeDuration()) return null
    const track = await Conversion.init({
        input, output, composable: true, tracks: 'primary', copy: false, trim: { start, end },
        video: { discard: true }, audio: audioSettings()
    })
    if (!track.utilizedTracks.length) throw new Error('Choose another music file. This format cannot be decoded.')
    return track
}

/** One part of a video as a portrait H.264/AAC MP4. [strict]: constant bitrate (a retry). */
async function encodePart(input, start, end, fill, fps, bps, strict, onProgress, isCancelled, edits, music) {
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() })
    const conversion = await Conversion.init({
        input, output, tracks: 'primary', copy: false, showWarnings: false,
        composable: true,
        trim: { start: edits.start + start, end: edits.start + end },
        video: {
            width: OUT_W, height: OUT_H, fit: fill ? 'cover' : 'contain',
            codec: 'avc', forceTranscode: true, allowTransformationMetadata: false,
            // Cap at 30 fps (60 fps phone video wastes bits); keep 24/25/29.97 as they are.
            frameRate: fps > MAX_FPS + 0.5 ? MAX_FPS : undefined,
            quality: new Quality({ bitrate: bps, bitrateMode: strict ? 'constant' : 'variable' }),
            keyFrameInterval: 2,
            hardwareAcceleration: 'prefer-hardware',
            process: titleProcessor(edits)
        },
        audio: music ? { discard: true } : audioSettings()
    })
    if (!conversion.utilizedTracks.some(track => track.isVideoTrack())) {
        const why = conversion.discardedTracks.map((t) => t.reason).join(', ')
        throw new Error(`This video can't be converted on this phone (${why || 'unsupported format'}).`)
    }
    const song = await musicTrack(music, output, start, end)
    const stop = setInterval(() => {
        if (isCancelled()) {
            conversion.cancel()
            song?.cancel()
        }
    }, 300)
    conversion.onProgress = onProgress
    try {
        await output.start()
        await Promise.all([conversion.execute(), song?.execute()])
        if (isCancelled()) throw new CancelledError()
        await output.finalize()
    } catch (e) {
        await Promise.allSettled([conversion.cancel(), song?.cancel(), output.cancel()])
        if (isCancelled()) throw new CancelledError()
        throw e
    } finally {
        clearInterval(stop)
    }
    return new Blob([output.target.buffer], { type: 'video/mp4' })
}

/** A still picture as a 5-second portrait clip (whole picture with black bars, or filled). */
async function photoClip(file, fill, edits, music, onProgress, isCancelled) {
    const bmp = await createImageBitmap(file)
    const canvas = new OffscreenCanvas(OUT_W, OUT_H)
    const g = canvas.getContext('2d')
    g.fillStyle = '#000'
    g.fillRect(0, 0, OUT_W, OUT_H)
    const scale = (fill ? Math.max : Math.min)(OUT_W / bmp.width, OUT_H / bmp.height)
    const w = bmp.width * scale, h = bmp.height * scale
    g.imageSmoothingQuality = 'high'
    g.drawImage(bmp, (OUT_W - w) / 2, (OUT_H - h) / 2, w, h)
    bmp.close()
    drawTitle(g, edits)

    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() })
    const source = new CanvasSource(canvas, {
        codec: 'avc', keyFrameInterval: 2,
        quality: new Quality({ bitrate: PHOTO_BPS, bitrateMode: 'variable' })
    })
    output.addVideoTrack(source, { frameRate: 30 })
    const song = await musicTrack(music, output, 0, PHOTO_SECONDS)
    const renderStill = async () => {
        const frames = PHOTO_SECONDS * 30
        for (let f = 0; f < frames; f++) {
            if (isCancelled()) throw new CancelledError()
            await source.add(f / 30, 1 / 30)
            onProgress((f + 1) / frames)
        }
        source.close()
    }
    try {
        await output.start()
        await Promise.all([renderStill(), song?.execute()])
        await output.finalize()
    } catch (e) {
        await Promise.allSettled([song?.cancel(), output.cancel()])
        throw e
    }
    return new Blob([output.target.buffer], { type: 'video/mp4' })
}
