// Storage for: the WhatsApp login (Baileys auth keys), connected devices, connect codes
// and daily usage. Postgres when DATABASE_URL is set (Render's disk is wiped on every
// restart, so the login must live in a database); otherwise in memory + files for local
// testing.
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg from 'pg'
import { config } from './config.js'

const today = () => new Date().toISOString().slice(0, 10)

const SCHEMA = `
CREATE TABLE IF NOT EXISTS wa_auth (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
    token_hash TEXT PRIMARY KEY,
    link_code TEXT UNIQUE,
    code_expires TIMESTAMPTZ,
    jid TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    linked_at TIMESTAMPTZ,
    last_seen TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS usage (
    token_hash TEXT NOT NULL REFERENCES devices(token_hash) ON DELETE CASCADE,
    day DATE NOT NULL,
    clips INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (token_hash, day)
);
`

class PgStore {
    constructor(url) {
        this.pool = new pg.Pool({ connectionString: url, max: 5 })
    }
    async init() { await this.pool.query(SCHEMA) }
    /**
     * Only one server may use the WhatsApp login at a time. During a deploy Render runs the
     * old and new server side by side; two sockets with one login get both logged out.
     * Waits until the old server exits (its connection, and so its lock, goes away).
     */
    async lockSender(log) {
        const client = await this.pool.connect()
        client.on('error', (e) => log.error(e, 'lock connection lost'))
        for (let waited = 0; ; waited += 5) {
            const r = await client.query('SELECT pg_try_advisory_lock(727001) AS ok')
            if (r.rows[0].ok) return
            if (waited % 30 === 0) log.warn('Another server still holds the WhatsApp login; waiting for it to stop')
            await new Promise((ok) => setTimeout(ok, 5000))
        }
    }
    async authGet(id) {
        const r = await this.pool.query('SELECT data FROM wa_auth WHERE id = $1', [id])
        return r.rows[0]?.data ?? null
    }
    async authSet(id, data) {
        if (data == null) await this.pool.query('DELETE FROM wa_auth WHERE id = $1', [id])
        else await this.pool.query(
            'INSERT INTO wa_auth (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data',
            [id, data])
    }
    async authClear() { await this.pool.query('DELETE FROM wa_auth') }

    async createDevice(tokenHash, code, expires) {
        await this.pool.query(
            'INSERT INTO devices (token_hash, link_code, code_expires) VALUES ($1, $2, $3)',
            [tokenHash, code, expires])
    }
    async getDevice(tokenHash) {
        const r = await this.pool.query(
            'UPDATE devices SET last_seen = now() WHERE token_hash = $1 RETURNING *', [tokenHash])
        return r.rows[0] ?? null
    }
    /** Links the device that owns [code] to [jid]. Returns false if the code is unknown or expired. */
    async linkCode(code, jid) {
        const r = await this.pool.query(
            `UPDATE devices SET jid = $2, linked_at = now(), link_code = NULL, code_expires = NULL
             WHERE link_code = $1 AND code_expires > now() RETURNING token_hash`, [code, jid])
        return r.rowCount > 0
    }
    async renewCode(tokenHash, code, expires) {
        await this.pool.query(
            'UPDATE devices SET link_code = $2, code_expires = $3 WHERE token_hash = $1',
            [tokenHash, code, expires])
    }
    async deleteDevice(tokenHash) { await this.pool.query('DELETE FROM devices WHERE token_hash = $1', [tokenHash]) }
    async clipsToday(tokenHash) {
        const r = await this.pool.query('SELECT clips FROM usage WHERE token_hash = $1 AND day = $2', [tokenHash, today()])
        return r.rows[0]?.clips ?? 0
    }
    /**
     * Takes one of today's clips if the device has any left, in a single statement so that
     * parallel uploads can't all pass the check. Returns the day it was counted on, or null.
     */
    async reserveClip(tokenHash, limit) {
        const day = today()
        const r = await this.pool.query(
            `INSERT INTO usage (token_hash, day, clips) VALUES ($1, $2, 1)
             ON CONFLICT (token_hash, day) DO UPDATE SET clips = usage.clips + 1
             WHERE usage.clips < $3 RETURNING clips`, [tokenHash, day, limit])
        return r.rowCount > 0 ? day : null
    }
    /** Gives back a clip reserved on [day] (the upload was rejected). */
    async releaseClip(tokenHash, day) {
        await this.pool.query(
            'UPDATE usage SET clips = greatest(clips - 1, 0) WHERE token_hash = $1 AND day = $2', [tokenHash, day])
    }
    /** Deletes devices never linked within a day, and usage older than a week. Returns counts. */
    async cleanup() {
        const d = await this.pool.query(
            `DELETE FROM devices WHERE jid IS NULL AND created_at < now() - interval '1 day'`)
        const u = await this.pool.query(`DELETE FROM usage WHERE day < current_date - 7`)
        return { devices: d.rowCount, usage: u.rowCount }
    }
    async stats() {
        const r = await this.pool.query(`SELECT
            (SELECT count(*) FROM devices WHERE jid IS NOT NULL)::int AS linked,
            (SELECT coalesce(sum(clips), 0) FROM usage WHERE day = $1)::int AS clips_today`, [today()])
        return r.rows[0]
    }
}

/** In-memory devices + file-based WhatsApp login. For running on your own PC only. */
class LocalStore {
    constructor(dir) { this.dir = dir; this.devices = new Map(); this.usage = new Map() }
    async init() { await mkdir(this.dir, { recursive: true }) }
    async lockSender() {}
    file(id) { return join(this.dir, id.replace(/[/:]/g, '_') + '.json') }
    async authGet(id) { try { return await readFile(this.file(id), 'utf8') } catch { return null } }
    async authSet(id, data) {
        if (data == null) await rm(this.file(id), { force: true })
        else await writeFile(this.file(id), data)
    }
    /** Empties the folder but keeps it: in Docker its parent belongs to root, not to us. */
    async authClear() {
        await mkdir(this.dir, { recursive: true })
        for (const f of await readdir(this.dir)) await rm(join(this.dir, f), { recursive: true, force: true })
    }

    async createDevice(tokenHash, code, expires) {
        this.devices.set(tokenHash, { token_hash: tokenHash, link_code: code, code_expires: expires, jid: null, created_at: new Date() })
    }
    async getDevice(tokenHash) { return this.devices.get(tokenHash) ?? null }
    async linkCode(code, jid) {
        for (const d of this.devices.values()) {
            if (d.link_code === code && d.code_expires > new Date()) {
                Object.assign(d, { jid, link_code: null, code_expires: null, linked_at: new Date() })
                return true
            }
        }
        return false
    }
    async renewCode(tokenHash, code, expires) {
        const d = this.devices.get(tokenHash)
        if (d) Object.assign(d, { link_code: code, code_expires: expires })
    }
    async deleteDevice(tokenHash) { this.devices.delete(tokenHash) }
    async clipsToday(tokenHash) { return this.usage.get(tokenHash + today()) ?? 0 }
    async reserveClip(tokenHash, limit) {
        const day = today()
        const k = tokenHash + day
        const n = this.usage.get(k) ?? 0
        if (n >= limit) return null
        this.usage.set(k, n + 1)
        return day
    }
    async releaseClip(tokenHash, day) {
        const k = tokenHash + day
        this.usage.set(k, Math.max((this.usage.get(k) ?? 0) - 1, 0))
    }
    async cleanup() {
        const dayAgo = Date.now() - 86_400_000
        const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)
        let devices = 0
        let usage = 0
        for (const [k, d] of this.devices) if (!d.jid && d.created_at < dayAgo) { this.devices.delete(k); devices++ }
        for (const k of this.usage.keys()) if (k.slice(-10) < weekAgo) { this.usage.delete(k); usage++ }
        return { devices, usage }
    }
    async stats() {
        let linked = 0
        for (const d of this.devices.values()) if (d.jid) linked++
        let clips = 0
        for (const [k, v] of this.usage) if (k.endsWith(today())) clips += v
        return { linked, clips_today: clips }
    }
}

export async function openStore() {
    const store = config.databaseUrl ? new PgStore(config.databaseUrl) : new LocalStore(config.authDir)
    await store.init()
    return store
}
