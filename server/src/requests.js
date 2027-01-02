import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'

const TTL = 15 * 60_000

// Only publish a chat link once all parts have arrived. Never put request IDs in logs.
export class ClipRequests {
    constructor(store, queue, log) {
        this.store = store
        this.queue = queue
        this.log = log
        this.pending = new Map()
        this.receipts = new Map()
        this.size = 0
    }

    hold(job, requestId, senderNumber) {
        let batch = this.pending.get(requestId)
        if (!requestId && job.index === 1) {
            requestId = randomBytes(10).toString('hex')
            batch = { owner: job.owner, jid: job.jid, parts: [], count: job.count }
            this.pending.set(requestId, batch)
        }
        if (!batch || batch.owner !== job.owner || batch.jid !== job.jid ||
            batch.count !== job.count || job.index !== batch.parts.length + 1 ||
            batch.expiresAt <= Date.now()) {
            return null
        }
        batch.parts.push(job)
        this.size++
        clearTimeout(batch.timer)
        batch.expiresAt = Date.now() + TTL
        batch.timer = setTimeout(() => this.expire(requestId), TTL).unref()
        const ready = job.index === job.count
        return {
            id: job.id, requestId, status: ready ? 'awaiting_request' : 'uploading',
            waLink: ready ? 'https://wa.me/' + senderNumber + '?text=' + encodeURIComponent('Get video ' + requestId) : null
        }
    }

    remove(id, batch, reason) {
        this.receipts.set(id, reason)
        setTimeout(() => this.receipts.delete(id), 86400000).unref()
        clearTimeout(batch.timer)
        this.pending.delete(id)
        this.size -= batch.parts.length
    }

    async expire(id) {
        const batch = this.pending.get(id)
        if (!batch) return
        this.remove(id, batch, "expired")
        for (const job of batch.parts) {
            await rm(job.path, { force: true }).catch(() => this.log.warn('pending clip cleanup failed'))
            await this.store.releaseClip(job.owner, job.day).catch(() => this.log.warn('pending clip refund failed'))
        }
    }

    async claim(id, message) {
        const batch = this.pending.get(id)
        const { remoteJid, remoteJidAlt } = message.key
        if (!batch) return this.receipts.get(id) ?? 'unknown'
        if (batch.jid !== remoteJid && batch.jid !== remoteJidAlt) return 'wrong_account'
        if (batch.parts.length !== batch.count) return 'incomplete'
        const device = await this.store.getDevice(batch.owner)
        if (device?.jid !== batch.jid) return 'link_changed'
        if (this.pending.get(id) !== batch) return this.receipts.get(id) ?? 'unknown'
        if (Date.now() >= batch.expiresAt) return 'expired'
        this.remove(id, batch, 'used')
        for (const job of batch.parts) {
            this.queue.add({ ...job, replyTo: message, recipient: remoteJid })
        }
        return "accepted"
    }
}
