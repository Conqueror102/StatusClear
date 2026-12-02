// Reads a clip's size/length and makes its chat thumbnail with ffmpeg (installed in the
// Docker image). Sending a proper thumbnail + dimensions matters: when Baileys has to guess
// them, WhatsApp is more likely to re-encode the video later.
import { execFile } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** @returns {{codec: string, width: number, height: number, seconds: number}} */
export async function probe(path) {
    const { stdout } = await run('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name,width,height:format=duration,format_name',
        '-of', 'json', path
    ], { timeout: 20_000 })
    const j = JSON.parse(stdout)
    const s = j.streams?.[0] ?? {}
    return {
        codec: s.codec_name ?? '',
        width: s.width ?? 0,
        height: s.height ?? 0,
        seconds: Math.round(Number(j.format?.duration) || 0),
        container: j.format?.format_name ?? ''
    }
}

/** Small JPEG (base64) from half a second in, like WhatsApp's own thumbnails. */
export async function thumbnail(path) {
    const out = path + '.jpg'
    try {
        await run('ffmpeg', [
            '-v', 'error', '-y', '-ss', '0.5', '-i', path,
            '-frames:v', '1', '-vf', 'scale=100:-2', '-q:v', '6', out
        ], { timeout: 20_000 })
        return (await readFile(out)).toString('base64')
    } catch {
        return undefined
    } finally {
        await rm(out, { force: true })
    }
}
