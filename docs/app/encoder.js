// StatusClear for iPhone: makes HD+ clips in the browser, like the Android app's HD_PLUS quality.
//
// Videos: portrait 1080x1920, H.264 at ~3.4 Mbps (hardware encoder through WebCodecs),
// at most 30 fps, AAC 128 kbps stereo, split into parts of `partSeconds`.
// Photos: a 5-second 1080x1920 clip, no sound.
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
const VIDEO_BPS = 3_400_000     // target; the Android app's HD+ clips measure ~3.8 Mbps
const LIMIT_BPS = 4_200_000     // whole-file average we stay under (Android HD_PLUS limit)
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
export async function makeClips(file, { fill, partSeconds, onProgress, isCancelled }) {
    if (file.type.startsWith('image/')) {
        const blob = await photoClip(file, fill, (p) => onProgress(p, 1, 1), isCancelled)
        return [{ blob, seconds: PHOTO_SECONDS }]
    }
    await ensureAac()
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS })
    try {
        const total = await input.computeDuration()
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
            // Some encoders overshoot the target on busy video: measure, and redo lower if needed.
            let bps = VIDEO_BPS
            let blob
            for (let attempt = 0; attempt < 3; attempt++) {
                blob = await encodePart(input, start, end, fill, fps, bps, attempt > 0, report, isCancelled)
                const avg = blob.size * 8 / (end - start)
                if (avg <= LIMIT_BPS) break
                bps = Math.max(800_000, Math.floor(bps * LIMIT_BPS / avg * 0.9))
            }
            clips.push({ blob, seconds: end - start })
        }
        onProgress(1, starts.length, starts.length)
        return clips
    } finally {
        input.dispose?.()
    }
}

/** One part of a video as a portrait H.264/AAC MP4. [strict]: constant bitrate (a retry). */
async function encodePart(input, start, end, fill, fps, bps, strict, onProgress, isCancelled) {
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() })
    const conversion = await Conversion.init({
        input, output, tracks: 'primary', copy: false, showWarnings: false,
        trim: { start, end },
        video: {
            width: OUT_W, height: OUT_H, fit: fill ? 'cover' : 'contain',
            codec: 'avc', forceTranscode: true, allowTransformationMetadata: false,
            // Cap at 30 fps (60 fps phone video wastes bits); keep 24/25/29.97 as they are.
            frameRate: fps > MAX_FPS + 0.5 ? MAX_FPS : undefined,
            quality: new Quality({ bitrate: bps, bitrateMode: strict ? 'constant' : 'variable' }),
            keyFrameInterval: 2,
            hardwareAcceleration: 'prefer-hardware'
        },
        audio: {
            codec: 'aac', forceTranscode: true, numberOfChannels: 2, sampleRate: 44100,
            quality: new Quality({ bitrate: AUDIO_BPS })
        },
        tags: {}
    })
    if (!conversion.isValid) {
        const why = conversion.discardedTracks.map((t) => t.reason).join(', ')
        throw new Error(`This video can't be converted on this phone (${why || 'unsupported format'}).`)
    }
    const stop = setInterval(() => { if (isCancelled()) conversion.cancel() }, 300)
    conversion.onProgress = onProgress
    try {
        await conversion.execute()
    } catch (e) {
        if (isCancelled()) throw new CancelledError()
        throw e
    } finally {
        clearInterval(stop)
    }
    return new Blob([output.target.buffer], { type: 'video/mp4' })
}

/** A still picture as a 5-second portrait clip (whole picture with black bars, or filled). */
async function photoClip(file, fill, onProgress, isCancelled) {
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

    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() })
    const source = new CanvasSource(canvas, {
        codec: 'avc', keyFrameInterval: 2,
        quality: new Quality({ bitrate: PHOTO_BPS, bitrateMode: 'variable' })
    })
    output.addVideoTrack(source, { frameRate: 30 })
    await output.start()
    const frames = PHOTO_SECONDS * 30
    for (let f = 0; f < frames; f++) {
        if (isCancelled()) { await output.cancel(); throw new CancelledError() }
        await source.add(f / 30, 1 / 30)
        onProgress((f + 1) / frames)
    }
    source.close()
    await output.finalize()
    return new Blob([output.target.buffer], { type: 'video/mp4' })
}
