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
// id it is linked to, and a daily clip count. Nothing else.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import express from 'express'
import pino from 'pino'
import { config } from './config.js'
import { probe, thumbnail } from './media.js'
import { Queue } from './queue.js'
import { openStore } from './store.js'
import { Sender } from './whatsapp.js'

const log = pino({ level: config.logLevel })
const store = await openStore()
const sender = new Sender(store, log)
const queue = new Queue(sender, log)

await rm(config.dataDir, { recursive: true, force: true })
await mkdir(config.dataDir, { recursive: true })
await sender.start()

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
    res.json({ ok: true, whatsapp: sender.status, queued: queue.length })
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

app.post('/api/clips', device, async (req, res) => {
    const d = req.device
    if (!d.jid) throw new HttpError(409, 'Connect WhatsApp first.')
    if (!sender.online) throw new HttpError(503, 'HD+ is resting right now. Use the offline version.')
    if (await store.clipsToday(d.token_hash) >= config.dailyClipLimit) {
        throw new HttpError(429, `You've used today's ${config.dailyClipLimit} HD+ clips. More tomorrow!`)
    }
    const maxBytes = config.maxClipMb * 1024 * 1024
    if (Number(req.get('content-length') || 0) > maxBytes) throw new HttpError(413, 'This clip is too large.')
    const index = Math.max(1, parseInt(req.get('x-clip-index') || '1', 10) || 1)
    const count = Math.max(index, parseInt(req.get('x-clip-count') || '1', 10) || 1)

    const id = randomBytes(9).toString('base64url')
    const path = join(config.dataDir, id + '.mp4')
    let received = 0
    req.on('data', (chunk) => {
        received += chunk.length
        if (received > maxBytes) req.destroy(new HttpError(413, 'This clip is too large.'))
    })
    try {
        await pipeline(req, createWriteStream(path))
        if ((await stat(path)).size === 0) throw new HttpError(400, 'Empty upload.')
        const info = await probe(path).catch(() => null)
        if (!info || info.codec !== 'h264' || !info.container.includes('mp4')) {
            throw new HttpError(415, 'Only StatusClear H.264 MP4 clips are accepted.')
        }
        if (info.seconds > config.maxClipSeconds) throw new HttpError(413, 'This clip is too long for Status.')
        const meta = { ...info, thumbnail: await thumbnail(path) }
        await store.addClip(d.token_hash)
        const job = queue.add({ id, path, jid: d.jid, meta, index, count })
        res.status(202).json({ id, status: job.status, position: queue.position(job) })
    } catch (e) {
        await rm(path, { force: true })
        throw e
    }
})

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
    const code = await sender.newPairingCode()
    res.json({
        pairingCode: code,
        steps: 'On the sender phone: WhatsApp → Settings → Linked devices → Link a device → Link with phone number instead → enter this code.'
    })
})

app.use((_req, _res, next) => next(new HttpError(404, 'Not found')))
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
    const known = err instanceof HttpError
    const status = known ? err.status : 500
    if (!known) log.error({ err, path: req.path }, 'request failed')
    if (!res.headersSent) res.status(status).json({ error: known ? err.message : 'Server error. Try again.' })
})

app.listen(config.port, () => log.info(`StatusClear HD+ server on :${config.port} (${config.databaseUrl ? 'Postgres' : 'local'} storage)`))
