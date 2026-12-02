// The StatusClear sender: one WhatsApp number logged in through Baileys (as a linked
// device). It links users who send "Connect SC-XXXXXX" and delivers their HD clips.
import makeWASocket, {
    Browsers, BufferJSON, DisconnectReason, fetchLatestBaileysVersion, initAuthCreds,
    jidNormalizedUser, makeCacheableSignalKeyStore, proto
} from 'baileys'
import { config } from './config.js'

const CODE_RE = /SC-[A-Z0-9]{6}/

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
        this.registered = false
        this.restartTimer = null
    }

    get online() { return this.status === 'open' }

    async start() {
        clearTimeout(this.restartTimer)
        const { state, saveCreds } = await useStoreAuthState(this.store)
        this.registered = !!state.creds.registered
        const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }))
        const sock = makeWASocket({
            version,
            auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, this.log) },
            logger: this.log.child({ module: 'baileys' }, { level: 'warn' }),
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
        sock.ev.on('messages.upsert', (u) => this.onMessages(u).catch((e) => this.log.error(e, 'incoming message failed')))
    }

    async onConnection({ connection, lastDisconnect, qr }, sock) {
        if (sock !== this.sock) return
        if (qr && !this.registered) {
            if (this.status !== 'needs_pairing') {
                this.log.warn('Waiting to be paired: open /admin/pair?key=ADMIN_KEY for a code')
            }
            this.status = 'needs_pairing'
        }
        if (connection === 'open') {
            this.status = 'open'
            this.pairingCode = null
            this.number = jidNormalizedUser(sock.user?.id ?? '').split('@')[0]
            this.log.info(`WhatsApp connected as ${this.number}`)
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
                await this.store.authClear()
            } else {
                this.status = 'reconnecting'
                this.log.warn({ code }, 'WhatsApp connection closed, reconnecting')
            }
            this.restartTimer = setTimeout(() => this.start().catch((e) => this.log.error(e, 'restart failed')), code === DisconnectReason.loggedOut ? 5000 : 3000)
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
        this.pairingCode = await this.sock.requestPairingCode(config.pairPhone)
        this.pairingAt = Date.now()
        this.log.warn(`Pairing code made for ${config.pairPhone}`)
        return this.pairingCode
    }

    async onMessages({ messages, type }) {
        if (type !== 'notify') return
        for (const m of messages) {
            const jid = m.key?.remoteJid
            if (m.key?.fromMe || !jid) continue
            if (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) continue
            const text = m.message?.conversation || m.message?.extendedTextMessage?.text || ''
            const match = text.toUpperCase().match(CODE_RE)
            if (!match) continue
            await this.sock.readMessages([m.key]).catch(() => {})
            const ok = await this.store.linkCode(match[0], jid)
            this.log.info({ ok }, 'connect code received')
            await this.sendText(jid, ok
                ? '✅ StatusClear is connected.\n\nYour HD videos will arrive in this chat. Go back to StatusClear to continue.'
                : '⚠️ That code has expired. Open StatusClear and tap *Connect WhatsApp* again.')
        }
    }

    async sendText(jid, text) {
        return this.sock.sendMessage(jid, { text })
    }

    /** Sends one clip. [meta] comes from media.probe() + media.thumbnail(). */
    async sendVideo(jid, path, meta) {
        return this.sock.sendMessage(jid, {
            video: { url: path },
            mimetype: 'video/mp4',
            jpegThumbnail: meta.thumbnail,
            width: meta.width,
            height: meta.height,
            seconds: meta.seconds
        })
    }
}
