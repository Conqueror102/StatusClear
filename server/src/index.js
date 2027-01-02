// StatusClear HD+ server.
//
//   POST /api/devices          → new device token + connect code (app shows "Connect WhatsApp")
//   GET  /api/devices/me       → { linked } (app polls this after the user sends the code)
//   POST /api/devices/me/code  → fresh connect code for an existing device
//   DELETE /api/devices/me     → disconnect (forget this phone)
//   POST /api/clips            → upload one finished clip (raw video/mp4 body)
//   GET  /api/clips/:id        → { status: queued | sending | sent | failed, position, error }
//   GET  /api/info             → sender number, limits, online
//   GET  /health               → always 200 (Render health check + keep-awake ping)
//   GET  /admin/status, /admin/pair   (X-Admin-Key header or ?key=)
//
// Privacy: originals never reach us — only finished clips, which are deleted as soon as
// they are delivered (or fail). We store a hash of each device token, the WhatsApp chat
// id it is linked to, daily usage and temporary encrypted HD+ requests.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import express from 'express'
import pino from 'pino'
import { config } from './config.js'
import { probe, thumbnail } from './media.js'
import { PgClipRequests } from './pg-requests.js'
import { ClipRequests } from './requests.js'
import { Queue } from './queue.js'
import { openStore } from './store.js'
import { Sender } from './whatsapp.js'

const log = pino({ level: config.logLevel })
const store = await openStore()
const sender = new Sender(store, log)
const queue = new Queue(sender, log)
const requests = store.pool ? new PgClipRequests(store.pool, queue, log, config) : new ClipRequests(store, queue, log)
await requests.init?.()
if (requests.tick) log.info('persistent clip requests enabled')
sender.onClipRequest = (id, message) => requests.claim(id, message)

await rm(config.dataDir, { recursive: true, force: true })
await mkdir(config.dataDir, { recursive: true })
// Start WhatsApp in the background: the web server must answer health checks meanwhile,
// or Render never switches over and the old server never stops.
store.lockSender(log)
    .then(() => {
        sender.scheduleStart()
        if (requests.sweep) {
            let running = false
            const recover = async () => {
                if (running || sender.stopping) return
                running = true
                try { await requests.tick() }
                catch { log.warn('clip recovery deferred') }
                finally { running = false }
            }
            void recover()
            setInterval(recover, 60_000).unref()
        }
    })
    .catch((e) => { log.error(e, 'could not start WhatsApp'); process.exit(1) })

// Forget devices that never got linked and old daily counts, so the database doesn't
// keep growing (anyone can create devices).
const cleanup = () => store.cleanup()
    .then((n) => { if (n.devices || n.usage) log.info(n, 'old rows deleted') })
    .catch((e) => log.warn(e, 'cleanup failed'))
setTimeout(cleanup, 60_000).unref()
setInterval(cleanup, 3_600_000).unref()

// Render sends SIGTERM to the old server after a deploy: close WhatsApp cleanly so the new one takes over.
process.on('SIGTERM', () => {
    log.warn('Stopping (SIGTERM)')
    try { sender.stop() } catch { /* already closed */ }
    setTimeout(() => process.exit(0), 1500)
})

const sha = (s) => createHash('sha256').update(s).digest('hex')
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no 0/O/1/I
const newCode = () => 'SC-' + Array.from({ length: 6 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('')
const codeExpiry = () => new Date(Date.now() + config.linkTtlMinutes * 60_000)
const waLink = (code) => sender.number
    ? `https://wa.me/${sender.number}?text=${encodeURIComponent(`Connect ${code}`)}`
    : null

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', 1)

class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status }
}

// The iPhone app is a web page on our website, so the browser asks before calling the API.
// Only our own site (and local testing) may call it from a browser.
app.use('/api', (req, res, next) => {
    const origin = req.get('origin')
    if (origin && config.webOrigins.includes(origin)) {
        res.set({
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': 'GET, POST, DELETE',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Clip-Index, X-Clip-Count, X-Request-Id, X-Clip-Caption',
            'Access-Control-Max-Age': '86400',
            Vary: 'Origin'
        })
    }
    if (req.method === 'OPTIONS') return res.status(204).end()
    next()
})

// ---------------------------------------------------------------- helpers

const ipHits = new Map()
function limitIp(req) {
    const now = Date.now()
    const e = ipHits.get(req.ip)
    if (!e || e.reset < now) {
        ipHits.set(req.ip, { count: 1, reset: now + 3_600_000 })
        return
    }
    if (++e.count > config.devicesPerIpPerHour) throw new HttpError(429, 'Too many new connections from this network. Try again in an hour.')
}
setInterval(() => {
    const now = Date.now()
    for (const [ip, e] of ipHits) if (e.reset < now) ipHits.delete(ip)
}, 600_000).unref()

/** Bearer device token → device row (req.device). */
async function device(req, _res, next) {
    const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '')
    if (token.length < 20) return next(new HttpError(401, 'Missing device token.'))
    const d = await store.getDevice(sha(token))
    if (!d) return next(new HttpError(401, 'Unknown device. Connect WhatsApp again.'))
    req.device = d
    next()
}

function admin(req, _res, next) {
    // Render's generated key is base64, so it can hold "+", which a URL query turns into a space.
    const raw = req.get('x-admin-key') || String(req.query.key || '').replace(/ /g, '+')
    const given = Buffer.from(raw.trim())
    const want = Buffer.from(config.adminKey.trim())
    if (!config.adminKey || given.length !== want.length || !timingSafeEqual(given, want)) {
        return next(new HttpError(403, 'Forbidden'))
    }
    next()
}

// ---------------------------------------------------------------- routes

app.get('/health', (_req, res) => {
    res.json({ ok: true, whatsapp: sender.status, queued: queue.length, clipRequests: requests.tick ? 'persistent' : 'local' })
})

app.get('/api/info', (_req, res) => {
    res.json({
        online: sender.online,
        number: sender.number || null,
        limits: {
            clipsPerDay: config.dailyClipLimit,
            maxClipBytes: config.maxClipMb * 1024 * 1024,
            maxClipSeconds: config.maxClipSeconds
        }
    })
})

app.post('/api/devices', async (req, res) => {
    limitIp(req)
    if (!sender.number) throw new HttpError(503, 'HD+ is not available right now.')
    const token = randomBytes(32).toString('base64url')
    const code = newCode()
    await store.createDevice(sha(token), code, codeExpiry())
    res.status(201).json({ token, code, waLink: waLink(code), expiresInMinutes: config.linkTtlMinutes })
})

app.get('/api/devices/me', device, async (req, res) => {
    res.json({
        linked: !!req.device.jid,
        clipsToday: await store.clipsToday(req.device.token_hash),
        clipsPerDay: config.dailyClipLimit,
        online: sender.online
    })
})

app.post('/api/devices/me/code', device, async (req, res) => {
    const code = newCode()
    await store.renewCode(req.device.token_hash, code, codeExpiry())
    res.json({ code, waLink: waLink(code), expiresInMinutes: config.linkTtlMinutes })
})

app.delete('/api/devices/me', device, async (req, res) => {
    await store.deleteDevice(req.device.token_hash)
    res.status(204).end()
})

/** Uploads in progress per device (the apps send parts one by one), and in total. */
const uploading = new Map()
let uploadsInProgress = 0

// Keep the old protocol for installed clients. New clients never fall back to auto-send.
app.post('/api/clips', device, (req, res) => uploadClip(req, res, false))
app.post('/api/requests', device, (req, res) => uploadClip(req, res, true))

async function uploadClip(req, res, waitForMessage) {
    const d = req.device
    if (!d.jid) throw new HttpError(409, 'Connect WhatsApp first.')
    if (!sender.online) throw new HttpError(503, 'HD+ is resting right now. Use the offline version.')
    const maxBytes = config.maxClipMb * 1024 * 1024
    if (Number(req.get('content-length') || 0) > maxBytes) throw new HttpError(413, 'This clip is too large.')
    const index = Math.max(1, parseInt(req.get('x-clip-index') || '1', 10) || 1)
    const count = Math.max(index, parseInt(req.get('x-clip-count') || '1', 10) || 1)

    let caption = ''
    if (waitForMessage) {
        if (!sender.number || !Number.isSafeInteger(count) || count > config.dailyClipLimit) {
            throw new HttpError(400, 'Check the sender and the number of clips.')
        }
        try { caption = decodeURIComponent(req.get('x-clip-caption') || '').trim() }
        catch { throw new HttpError(400, 'Invalid caption.') }
        if (caption.length > 500) throw new HttpError(400, 'Keep the caption under 500 characters.')
    }

    // Check and take both upload slots before the first await, so parallel requests can't
    // all pass the checks. Uploads still in progress count towards the queue limit.
    if (queue.length + requests.size + uploadsInProgress >= config.maxQueuedClips) {
        throw new HttpError(503, 'HD+ is very busy right now. Try again in a few minutes.')
    }
    const busy = uploading.get(d.token_hash) ?? 0
    if (busy >= config.uploadsPerDevice) throw new HttpError(429, 'Another clip is still uploading. Try again when it has finished.')
    uploading.set(d.token_hash, busy + 1)
    uploadsInProgress++

    const id = randomBytes(9).toString('base64url')
    const path = join(config.dataDir, id + '.mp4')
    let day = null
    try {
        // Count the clip before reading it, so parallel uploads can't all slip under the limit.
        day = await store.reserveClip(d.token_hash, config.dailyClipLimit)
        if (!day) throw new HttpError(429, `You've used today's ${config.dailyClipLimit} HD+ clips. More tomorrow!`)
        let received = 0
        req.on('data', (chunk) => {
            received += chunk.length
            if (received > maxBytes) req.destroy(new HttpError(413, 'This clip is too large.'))
        })
        await pipeline(req, createWriteStream(path))
        if ((await stat(path)).size === 0) throw new HttpError(400, 'Empty upload.')
        const info = await probe(path).catch(() => null)
        if (!info || info.codec !== 'h264' || !info.container.includes('mp4')) {
            throw new HttpError(415, 'Only StatusClear H.264 MP4 clips are accepted.')
        }
        if (info.seconds > config.maxClipSeconds) throw new HttpError(413, 'This clip is too long for Status.')
        const meta = { ...info, thumbnail: await thumbnail(path) }
        const clip = { id, path, jid: d.jid, meta, index, count }
        if (waitForMessage) {
            if (!sender.online || !sender.number) throw new HttpError(503, 'The sender went offline. Please try again.')
            const pending = await requests.hold({ ...clip, owner: d.token_hash, day, caption },
                req.get('x-request-id'), sender.number)
            if (pending?.full) throw new HttpError(503, 'Temporary video storage is full. Please retry in a few minutes.')
            if (!pending) throw new HttpError(409, 'This upload expired or arrived out of order. Try again.')
            return res.status(202).json(pending)
        }
        const job = queue.add(clip)
        res.status(202).json({ id, status: job.status, position: queue.position(job) })
    } catch (e) {
        // Give the clip back even if the file can't be deleted; keep the original error.
        await rm(path, { force: true }).catch((err) => log.warn(err, 'could not delete a rejected clip'))
        if (day) await store.releaseClip(d.token_hash, day).catch((err) => log.warn(err, 'could not give back a clip'))
        throw e
    } finally {
        uploadsInProgress--
        const left = (uploading.get(d.token_hash) ?? 1) - 1
        if (left > 0) uploading.set(d.token_hash, left)
        else uploading.delete(d.token_hash)
    }
}

app.get('/api/clips/:id', device, (req, res) => {
    const job = queue.get(req.params.id)
    if (!job || job.jid !== req.device.jid) throw new HttpError(404, 'Unknown clip.')
    res.json({ id: job.id, status: job.status, position: queue.position(job), error: job.error ?? null })
})

app.get('/admin/status', admin, async (_req, res) => {
    res.json({
        whatsapp: sender.status, number: sender.number || null, registered: sender.registered,
        pairingCode: sender.pairingCode, queued: queue.length, ...(await store.stats())
    })
})

app.get('/admin/pair', admin, async (_req, res) => {
    if (sender.registered) return res.json({ ok: true, message: `Already paired as ${sender.number || 'the sender number'}.` })
    let code
    try {
        code = await sender.newPairingCode()
    } catch (e) {
        throw new HttpError(503, e?.output?.statusCode ? 'The connection is restarting. Reload this page in 10 seconds.' : e.message)
    }
    const shown = `${code.slice(0, 4)}-${code.slice(4)}`
    res.type('html').send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pair the sender</title><body style="font-family:system-ui;background:#111;color:#eee;padding:24px;max-width:520px">
<h2>Pairing code for +${config.pairPhone}</h2>
<p style="font-size:44px;letter-spacing:6px;font-weight:700;margin:16px 0">${shown}</p>
<ol><li>On the phone with <b>+${config.pairPhone}</b>: WhatsApp → ⋮ → Linked devices → Link a device</li>
<li>Tap <b>Link with phone number instead</b></li><li>Type the code above within about a minute</li></ol>
<p>Didn't work? Wait 10 seconds and reload this page for a new code. Reloading within a minute shows the same code.</p>
<p>Check it worked: <code>/admin/status</code> should say <b>"whatsapp": "open"</b>.</p></body>`)
})

app.use((_req, _res, next) => next(new HttpError(404, 'Not found')))
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
    const known = err instanceof HttpError
    const status = known ? err.status : 500
    if (!known) log.error({ route: req.route?.path, code: /^[A-Z0-9]{5}$/.test(err.code) ? err.code : 'internal' }, 'request failed')
    if (!res.headersSent) res.status(status).json({ error: known ? err.message : 'Server error. Try again.' })
})

app.listen(config.port, () => log.info(`StatusClear HD+ server on :${config.port} (${config.databaseUrl ? 'Postgres' : 'local'} storage)`))
