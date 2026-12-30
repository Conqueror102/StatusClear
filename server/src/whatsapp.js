// The StatusClear sender: one WhatsApp number logged in through Baileys (as a linked
// device). It links users who send "Connect SC-XXXXXX" and delivers their HD clips.
import { randomUUID } from 'node:crypto'
import makeWASocket, {
    Browsers, BufferJSON, DisconnectReason, fetchLatestBaileysVersion,
    fetchLatestWaWebVersion, initAuthCreds,
    jidNormalizedUser, makeCacheableSignalKeyStore, normalizeMessageContent, proto
} from 'baileys'
import { config } from './config.js'

const CODE_RE = /SC-[A-Z0-9]{6}/
/** Connect messages one chat may send in [ATTEMPT_WINDOW_MS]; extra ones get no reply. */
const MAX_ATTEMPTS = 5
const ATTEMPT_WINDOW_MS = 10 * 60_000

/** Baileys auth state kept in our store (Postgres on Render). */
async function useStoreAuthState(store) {
    const read = async (id) => {
        const raw = await store.authGet(id)
        return raw ? JSON.parse(raw, BufferJSON.reviver) : null
    }
    const write = (id, value) => store.authSet(id, JSON.stringify(value, BufferJSON.replacer))
    const creds = (await read('creds')) || initAuthCreds()
    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const out = {}
                    await Promise.all(ids.map(async (id) => {
                        let value = await read(`${type}-${id}`)
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value)
                        }
                        out[id] = value
                    }))
                    return out
                },
                set: async (data) => {
                    const tasks = []
                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id]
                            tasks.push(value ? write(`${category}-${id}`, value) : store.authSet(`${category}-${id}`, null))
                        }
                    }
                    await Promise.all(tasks)
                }
            }
        },
        saveCreds: () => write('creds', creds)
    }
}

export class Sender {
    constructor(store, logger) {
        this.store = store
        this.log = logger
        this.sock = null
        /** starting | needs_pairing | open | reconnecting | logged_out */
        this.status = 'starting'
        this.number = ''
        this.pairingCode = null
        this.pairingAt = 0
        /** WhatsApp refused pairing codes for a while (rate-overlimit): don't ask again before this. */
        this.pairBlockedUntil = 0
        /** Ids of connect messages already answered. */
        this.seen = new Set()
        /** Recent connect attempts per chat: jid → { count, reset }. */
        this.attempts = new Map()
        this.attemptsSweptAt = 0
        this.registered = false
        this.restartTimer = null
        this.retryDelay = 5000
        this.clearLoginOnStart = false
        this.stopping = false
    }

    get online() { return this.status === 'open' }

    scheduleStart(delay = 0) {
        if (this.stopping || this.restartTimer) return
        this.restartTimer = setTimeout(async () => {
            this.restartTimer = null
            try {
                await this.start()
            } catch {
                const retryInMs = this.retryDelay
                this.retryDelay = Math.min(retryInMs * 2, 60_000)
                this.log.warn({ retryInMs }, 'WhatsApp startup failed; retrying')
                this.scheduleStart(retryInMs)
            }
        }, delay)
    }

    stop() {
        this.stopping = true
        clearTimeout(this.restartTimer)
        this.sock?.end(undefined)
    }

    async start() {
        if (this.clearLoginOnStart) {
            await this.store.authClear()
            this.clearLoginOnStart = false
        }
        const { state, saveCreds } = await useStoreAuthState(this.store)
        this.registered = !!state.creds.registered
        // A pairing request stores the number as `me`; if the pairing never finished, Baileys
        // would try to log in with it and get kicked out. Start the registration over instead.
        if (!state.creds.registered && state.creds.me && state.creds.pairingCode) {
            state.creds.me = undefined
            state.creds.pairingCode = undefined
            await saveCreds()
        }
        // The live WhatsApp Web version (Baileys' own list lags behind, and old versions can't pair).
        const { version } = await fetchLatestWaWebVersion().catch(() => fetchLatestBaileysVersion()).catch(() => ({ version: undefined }))
        if (this.stopping) return
        const sock = makeWASocket({
            version,
            auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, this.log) },
            logger: this.log.child({ module: 'baileys' }, { level: process.env.BAILEYS_LOG || 'warn' }),
            browser: Browsers.ubuntu('Chrome'),
            markOnlineOnConnect: false,
            syncFullHistory: false,
            generateHighQualityLinkPreview: false,
            // Each login offer lives 2 minutes instead of 20 s, so the connection doesn't
            // restart (and cancel the pairing code) while someone is typing the code.
            qrTimeout: 120_000
        })
        this.sock = sock
        sock.ev.on('creds.update', async () => {
            await saveCreds()
            this.registered = !!state.creds.registered
        })
        sock.ev.on('connection.update', (u) => this.onConnection(u, sock))
        sock.ev.on('messages.upsert', (u) => this.onMessages(u).catch(() => this.log.error('incoming message failed')))
    }

    async onConnection({ connection, lastDisconnect, qr }, sock) {
        if (this.stopping || sock !== this.sock) return
        if (qr && !this.registered) {
            if (this.status !== 'needs_pairing') {
                this.log.warn('Waiting to be paired: open /admin/pair?key=ADMIN_KEY for a code')
            }
            this.status = 'needs_pairing'
        }
        if (connection === 'open') {
            this.status = 'open'
            this.retryDelay = 5000
            this.pairingCode = null
            this.number = jidNormalizedUser(sock.user?.id ?? '').split('@')[0]
            this.log.info('WhatsApp connected')
        }
        if (connection === 'close') {
            // A pairing code belongs to one connection; it stops working once that closes.
            this.pairingCode = null
            const code = lastDisconnect?.error?.output?.statusCode
            if (code === DisconnectReason.loggedOut) {
                // The number was unlinked (or banned). Forget the login and wait for a new pairing.
                this.log.error('WhatsApp logged out — clearing the login; pair the number again')
                this.status = 'logged_out'
                this.pairingCode = null
                this.clearLoginOnStart = true
            } else {
                this.status = 'reconnecting'
                this.log.warn({ code }, 'WhatsApp connection closed, reconnecting')
            }
            this.sock = null
            this.scheduleStart(code === DisconnectReason.loggedOut ? 5000 : 3000)
        }
    }

    /**
     * A pairing code for the sender number. The same code is returned for 60 s, so reloading
     * the admin page doesn't cancel the code someone is typing (each new request does).
     */
    async newPairingCode() {
        if (this.registered) throw new Error('Already paired. Unlink it in WhatsApp first if you want to pair again.')
        if (!config.pairPhone) throw new Error('Set PAIR_PHONE first.')
        if (this.status !== 'needs_pairing') throw new Error('The connection is restarting. Reload this page in 10 seconds.')
        if (this.pairingCode && Date.now() - this.pairingAt < 60_000) return this.pairingCode
        const wait = Math.ceil((this.pairBlockedUntil - Date.now()) / 60_000)
        if (wait > 0) throw new Error(`WhatsApp is refusing new codes for this number (too many tries). Try again in ${wait} min, once.`)

        // Baileys returns the code without waiting for WhatsApp's answer, so listen for a refusal.
        const sock = this.sock
        let onError
        const refusal = new Promise((resolve) => {
            onError = (frame) => resolve(frame)
            sock.ws.on('CB:iq,type:error', onError)
            setTimeout(() => resolve(null), 5000)
        })
        const code = await sock.requestPairingCode(config.pairPhone)
        const frame = await refusal
        sock.ws.off('CB:iq,type:error', onError)
        const err = Array.isArray(frame?.content) ? frame.content.find((c) => c.tag === 'error')?.attrs : null
        if (err) {
            sock.authState.creds.me = undefined
            sock.authState.creds.pairingCode = undefined
            sock.ev.emit('creds.update', sock.authState.creds)
            this.pairingCode = null
            this.log.error({ err }, 'WhatsApp refused the pairing code')
            if (err.code === '429') {
                this.pairBlockedUntil = Date.now() + 60 * 60_000
                throw new Error('WhatsApp is refusing new codes for this number (too many tries). Wait 1 hour, then reload this page once.')
            }
            throw new Error(`WhatsApp refused the code (${err.code} ${err.text}). Check PAIR_PHONE is the sender's number.`)
        }
        this.pairingCode = code
        this.pairingAt = Date.now()
        this.log.warn('WhatsApp accepted the pairing request')
        return code
    }

    async onMessages({ messages, type }) {
        let directMessages = 0
        let withoutText = 0
        let connectCandidates = 0
        for (const m of messages) {
            const jid = m.key?.remoteJid
            if (!jid || m.key?.fromMe || jid.endsWith('@g.us') ||
                jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) continue
            directMessages++
            const content = normalizeMessageContent(m.message)
            const text = content?.conversation || content?.extendedTextMessage?.text || ''
            if (!text) withoutText++
            const request = /^Get video ([a-f0-9]{20})$/i.exec(text.trim())
            if (request) {
                if ((type === 'notify' || type === 'append') && m.key.id &&
                    (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid'))) {
                    try {
                        const accepted = await this.onClipRequest(request[1].toLowerCase(), m)
                        this.log.info({ accepted }, 'clip request processed')
                    } catch {
                        this.log.warn('clip request failed')
                    }
                }
                continue
            }
            if (!/\bCONNECT\b/i.test(text) && !CODE_RE.test(text.toUpperCase())) continue
            connectCandidates++

            const attemptId = randomUUID()
            this.log.info({ attemptId }, 'connect message received')
            const skip = (reason) => this.log.info({ attemptId, reason }, 'connect message skipped')
            const match = text.toUpperCase().match(CODE_RE)
            if (type !== 'notify' && type !== 'append') { skip('unsupported_event'); continue }
            if (!match) { skip('invalid_format'); continue }

            const id = m.key?.id
            if (id && this.seen.has(id)) { skip('duplicate'); continue }
            if (id) {
                this.seen.add(id)
                if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value)
            }

            let stage = 'link'
            try {
                if (!this.allowAttempt(jid)) { skip('rate_limited'); continue }
                const ok = await this.store.linkCode(match[0], jid)
                if (ok) this.log.info({ attemptId }, 'connect account linked')
                else skip('code_unavailable')
                // A recovered message can link only while its code is still active.
                // Avoid sending expiration replies to historical messages.
                if (!ok && type === 'append') continue
                stage = 'reply'
                await this.sendText(jid, ok
                    ? '✅ StatusClear is connected.\n\nYour HD videos will arrive in this chat. Go back to StatusClear to continue.'
                    : '⚠️ That code has expired. Open StatusClear and tap *Connect WhatsApp* again.')
                this.log.info({ attemptId, linked: ok }, 'connect reply sent')
            } catch {
                if (stage === 'link' && id) this.seen.delete(id)
                this.log.warn({ attemptId, stage }, 'connect processing failed')
            }
        }
        if (directMessages) {
            const eventType = type === 'notify' || type === 'append' ? type : 'other'
            this.log.info({ eventType, directMessages, withoutText, connectCandidates }, 'incoming WhatsApp batch')
        }
    }

    allowAttempt(jid) {
        const now = Date.now()
        // Forget expired windows at most once a minute, not on every message.
        if (now - this.attemptsSweptAt > 60_000) {
            this.attemptsSweptAt = now
            for (const [k, e] of this.attempts) if (e.reset < now) this.attempts.delete(k)
        }
        const e = this.attempts.get(jid)
        if (!e || e.reset < now) {
            this.attempts.set(jid, { count: 1, reset: now + ATTEMPT_WINDOW_MS })
            return true
        }
        return ++e.count <= MAX_ATTEMPTS
    }

    async sendText(jid, text) {
        return this.sock.sendMessage(jid, { text })
    }

    /** Sends one clip. [meta] comes from media.probe() + media.thumbnail(). */
    async sendVideo(jid, path, meta, caption, replyTo) {
        return this.sock.sendMessage(jid, {
            video: { url: path },
            mimetype: 'video/mp4',
            jpegThumbnail: meta.thumbnail,
            width: meta.width,
            height: meta.height,
            seconds: meta.seconds,
            caption: caption || undefined
        }, replyTo ? { quoted: replyTo } : {})
    }
}
