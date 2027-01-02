// Durable HD+ requests. Only a digest of the link is persisted. Keep media
// out of logs, use bounded chunks and authenticate each chunk and its position.
import { createHash, createCipheriv, createDecipheriv, randomBytes, hkdfSync } from 'node:crypto'
import { open, rm } from 'node:fs/promises'
import { join } from 'node:path'

const TTL = 15 * 60_000
const RECEIPT = 24 * 60 * 60_000
const CHUNK = 1024 * 1024
const digest = id => createHash('sha256').update(id).digest('hex')
const schema = `
CREATE TABLE IF NOT EXISTS sc_requests (
    rid text PRIMARY KEY, owner text, jid text, total int NOT NULL,
    state text NOT NULL DEFAULT 'pending', expires bigint NOT NULL,
    reply bytea, failed boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS sc_requests_expiry ON sc_requests(expires);
CREATE TABLE IF NOT EXISTS sc_parts (
    id text PRIMARY KEY, rid text NOT NULL REFERENCES sc_requests ON DELETE CASCADE,
    idx int NOT NULL, day date NOT NULL, bytes bigint NOT NULL,
    metadata bytea NOT NULL, lease bigint NOT NULL DEFAULT 0, UNIQUE(rid,idx)
);
CREATE TABLE IF NOT EXISTS sc_chunks (
    part text NOT NULL REFERENCES sc_parts ON DELETE CASCADE,
    seq int NOT NULL, data bytea NOT NULL, PRIMARY KEY(part,seq)
);`

export class PgClipRequests {
    constructor(pool, queue, log, config) {
        this.pool = pool
        this.queue = queue
        this.log = log
        this.dir = config.dataDir
        this.capacity = config.maxQueuedClips
        this.maxBytes = config.requestStorageMb * 1024 * 1024
        this.key = hkdfSync('sha256', config.adminKey || config.databaseUrl, 'statusclear', 'temporary-media-v1', 32)
        // SQL admission checks include previously stored clips. No in-memory pending jobs.
        this.size = 0
        this.nextCheck = 0
    }

    seal(label, bytes) {
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', this.key, iv)
        cipher.setAAD(Buffer.from(label))
        return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()])
    }

    unseal(label, bytes) {
        bytes = Buffer.from(bytes)
        const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12))
        decipher.setAAD(Buffer.from(label))
        decipher.setAuthTag(bytes.subarray(-16))
        return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()])
    }

    async transaction(fn) {
        const c = await this.pool.connect()
        try {
            await c.query('BEGIN')
            const result = await fn(c)
            await c.query('COMMIT')
            return result
        } catch (e) {
            await c.query('ROLLBACK').catch(() => {})
            throw e
        } finally { c.release() }
    }

    async init() {
        await this.pool.query(schema)
    }

    async hold(job, requestId, senderNumber) {
        if (job.index === 1 && !requestId) requestId = randomBytes(10).toString('hex')
        else if (job.index === 1 || !/^[a-f0-9]{20}$/.test(requestId || '')) return null
        const rid = digest(requestId)
        const { id, owner, jid, count, index, meta, caption, day } = job
        const file = await open(job.path, 'r')
        try {
            const { size } = await file.stat()
            const result = await this.transaction(async c => {
                // Serialize admissions. No large upload body is read from the network while locked.
                await c.query('SELECT pg_advisory_xact_lock(727002)')
                const { rows: [usage] } = await c.query('SELECT count(*) AS n,coalesce(sum(bytes),0) AS bytes FROM sc_parts')
                if (+usage.n >= this.capacity || +usage.bytes + size > this.maxBytes) return { full: true }
                if (index === 1) {
                    await c.query('INSERT INTO sc_requests(rid,owner,jid,total,expires) VALUES($1,$2,$3,$4,$5)',
                        [rid, owner, jid, count, Date.now()+TTL])
                } else {
                    const { rows: [r] } = await c.query(`SELECT *, (SELECT count(*) FROM sc_parts WHERE rid=$1) AS n
                        FROM sc_requests WHERE rid=$1 FOR UPDATE`, [rid])
                    if (!r || r.state !== 'pending' || r.owner !== owner || r.jid !== jid ||
                        r.total !== count || +r.n !== index - 1 || +r.expires <= Date.now()) return null
                }
                const metadata = this.seal(id, JSON.stringify({ meta, caption }))
                await c.query('INSERT INTO sc_parts(id,rid,idx,day,bytes,metadata) VALUES($1,$2,$3,$4,$5,$6)',
                    [id,rid,index,day,size,metadata])
                let seq = 0, copied = 0
                for await (const bytes of file.createReadStream({highWaterMark: CHUNK, autoClose: false})) {
                    const sealed = this.seal(id + ':' + seq, bytes)
                    await c.query('INSERT INTO sc_chunks(part,seq,data) VALUES($1,$2,$3)', [id,seq++,sealed])
                    copied += bytes.length
                }
                if (!copied || copied !== size) throw Error('Incomplete clip')
                await c.query('UPDATE sc_requests SET expires=$2 WHERE rid=$1', [rid,Date.now()+TTL])
                const ready = index === count
                return { id, requestId, status: ready ? 'awaiting_request' : 'uploading',
                    waLink: ready ? 'https://wa.me/' + senderNumber + '?text=' + encodeURIComponent('Get video '+requestId) : null }
            })
            if (result?.id) this.nextCheck = Math.min(this.nextCheck, Date.now()+TTL)
            return result
        } finally {
            await file.close().catch(() => {})
            await rm(job.path,{force:true}).catch(() => this.log.warn('temporary upload cleanup failed'))
        }
    }

    // Final receipts contain no media, caption, account or phone. Refund outstanding
    // reservations in the same transaction as expiry, exactly once per stored part.
    async retire(c, rid, state) {
        await c.query(`UPDATE usage u SET clips=greatest(0,u.clips-x.n::int)
            FROM (SELECT owner,day,count(*) n FROM sc_requests JOIN sc_parts USING(rid)
                WHERE rid=$1 GROUP BY owner,day) x WHERE u.token_hash=x.owner AND u.day=x.day`, [rid])
        await c.query('DELETE FROM sc_parts WHERE rid=$1',[rid])
        await c.query(`UPDATE sc_requests SET owner=NULL,jid=NULL,reply=NULL,state=$2,expires=$3 WHERE rid=$1`,
            [rid,state,Date.now()+RECEIPT])
    }

    async claim(id, message) {
        const rid = digest(id)
        const { remoteJid, remoteJidAlt, id: messageId } = message.key
        const result = await this.transaction(async c => {
            const { rows: [r] } = await c.query('SELECT * FROM sc_requests WHERE rid=$1 FOR UPDATE',[rid])
            if (!r) return 'unknown'
            if (r.state !== 'pending') return r.state
            if (+r.expires <= Date.now()) {
                await this.retire(c,rid,'expired')
                return 'expired'
            }
            if (r.jid !== remoteJid && r.jid !== remoteJidAlt) return 'wrong_account'
            const {rows:[d]} = await c.query('SELECT jid FROM devices WHERE token_hash=$1 FOR SHARE',[r.owner])
            if (!d || d.jid !== r.jid) return 'link_changed'
            const {rows:[parts]} = await c.query('SELECT count(*) AS n FROM sc_parts WHERE rid=$1',[rid])
            if (+parts.n !== r.total) return 'incomplete'
            const reply = this.seal(rid, JSON.stringify({remoteJid,id:messageId,fromMe:false}))
            await c.query("UPDATE sc_requests SET state='queued',reply=$2,expires=$3 WHERE rid=$1",
                [rid,reply,Date.now()+30*60_000])
            return 'accepted'
        })
        if (result === 'accepted') {
            this.nextCheck = 0
            await this.resume(rid).catch(() => this.log.warn('clip scheduling deferred'))
        }
        return result
    }

    async resume(rid = null) {
        const {rows} = await this.pool.query(`SELECT p.id,p.idx,p.rid,r.total,r.reply,r.jid
            FROM sc_parts p JOIN sc_requests r USING(rid)
            WHERE r.state='queued' AND r.expires>$1 AND ($2::text IS NULL OR r.rid=$2)
            AND NOT EXISTS (SELECT 1 FROM sc_parts prev
                WHERE prev.rid=p.rid AND prev.idx<=p.idx AND prev.lease>$1)
            ORDER BY r.expires,p.idx`,[Date.now(),rid])
        for (const p of rows) {
            if (this.queue.get(p.id)) continue
            const key = JSON.parse(this.unseal(p.rid,p.reply).toString())
            const job = {id:p.id, jid:p.jid, index:p.idx, count:p.total, recipient:key.remoteJid,
                replyTo:{key, message:{conversation:'Get video'}}, path:join(this.dir,p.id+'.mp4'),
                messageId:'3EB0'+digest(p.id).slice(0,18).toUpperCase(),
                prepare: () => this.prepare(job), complete: status => this.complete(p.rid,p.id,status)}
            this.queue.add(job)
        }
    }

    async prepare(job) {
        if (job.meta) return true
        if (!job.leased) {
            const {rows:[part]} = await this.pool.query(`UPDATE sc_parts SET lease=$2 WHERE id=$1 AND lease<=$3
                RETURNING bytes,metadata`,[job.id,Date.now()+120000,Date.now()])
            if (!part) return false
            job.leased = part
        }
        const {bytes,metadata} = job.leased
        const info = JSON.parse(this.unseal(job.id,metadata).toString())
        const file = await open(job.path,'w',0o600)
        try {
            let seq = 0, copied = 0
            while (copied < +bytes) {
                const { rows } = await this.pool.query(
                    'SELECT seq,data FROM sc_chunks WHERE part=$1 AND seq>=$2 ORDER BY seq LIMIT 2',[job.id,seq])
                if (!rows.length) throw Error('Missing clip data')
                for (const row of rows) {
                    if (row.seq !== seq) throw Error('Missing clip chunk')
                    const chunk = this.unseal(job.id+':'+seq++,row.data)
                    await file.writeFile(chunk)
                    copied += chunk.length
                }
            }
            if (copied !== +bytes) throw Error('Incomplete clip')
        } finally { await file.close() }
        job.caption = info.caption
        job.meta = info.meta
        return true
    }

    async complete(rid,id,status) {
        await this.transaction(async c => {
            const {rows:[r]}=await c.query("SELECT * FROM sc_requests WHERE rid=$1 AND state='queued' FOR UPDATE",[rid])
            if (!r) return
            const {rows:[part]}=await c.query('DELETE FROM sc_parts WHERE id=$1 RETURNING day::text AS day',[id])
            if (!part) return
            if (status === 'failed') {
                await c.query('UPDATE usage SET clips=greatest(0,clips-1) WHERE token_hash=$1 AND day=$2',[r.owner,part.day])
                await c.query('UPDATE sc_requests SET failed=true WHERE rid=$1',[rid])
            }
            if (!(await c.query('SELECT 1 FROM sc_parts WHERE rid=$1 LIMIT 1',[rid])).rows.length)
                await this.retire(c,rid,r.failed || status === 'failed' ? 'failed' : 'used')
        })
    }

    // On an idle server do not issue a transaction every minute. Wake up for
    // the first expiry, outstanding deliveries or a periodic cross-instance check.
    async tick() {
        if (this.nextCheck <= Date.now()) await this.sweep()
    }

    async sweep() {
        this.nextCheck = Date.now() + TTL
        try {
            const {rows:[due]} = await this.pool.query(
                "SELECT min(expires) AS deadline, bool_or(state='queued') AS queued FROM sc_requests")
            if (due.queued) this.nextCheck = 0
            if (due.deadline && +due.deadline > Date.now()) this.nextCheck = Math.min(this.nextCheck,+due.deadline)
            if (due.deadline && +due.deadline <= Date.now()) {
                this.nextCheck = 0
                await this.expireDue()
            }
            if (due.queued) await this.resume()
        } catch (error) {
            this.nextCheck = 0
            throw error
        }
    }

    async expireDue() {
        await this.transaction(async c => {
            const {rows}=await c.query(`SELECT rid,state FROM sc_requests WHERE expires<=$1
                AND state IN ('pending','queued') FOR UPDATE SKIP LOCKED`,[Date.now()])
            for (const r of rows) await this.retire(c,r.rid,r.state === 'pending'?'expired':'failed')
            await c.query("DELETE FROM sc_requests WHERE owner IS NULL AND expires<=$1",[Date.now()])
        })
    }
}
