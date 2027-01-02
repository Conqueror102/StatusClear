import { rm } from 'node:fs/promises'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const MAX_ATTEMPTS = 3
const OFFLINE_GIVE_UP_MS = 30 * 60_000
const KEEP_FINISHED_MS = 2 * 60 * 60_000

export class Queue {
    constructor(sender, log) {
        this.sender = sender
        this.log = log
        this.jobs = new Map()
        this.waiting = []
        this.running = false
        setInterval(() => this.forgetOld(), 10 * 60_000).unref()
    }

    get length() { return this.waiting.length }

    add(job) {
        Object.assign(job, { status: 'queued', attempts: 0, createdAt: Date.now() })
        this.jobs.set(job.id, job)
        this.waiting.push(job)
        this.kick()
        return job
    }

    get(id) { return this.jobs.get(id) }

    position(job) {
        const i = this.waiting.indexOf(job)
        return i < 0 ? 0 : i + 1
    }

    async finish(job, status, error) {
        job.status = status
        job.error = error
        job.finishedAt = Date.now()
        this.waiting.shift()
        if (job.complete) {
            const settle = async () => {
                try { await job.complete(status) }
                catch {
                    this.log.warn('clip receipt update deferred')
                    if (Date.now() - job.finishedAt < 30 * 60_000) setTimeout(settle, 5000).unref()
                }
            }
            await settle()
        }
        if (status === 'failed' && job.recipient) {
            const reason = this.sender.online ? 'delivery_failed' : 'sender_offline'
            this.log.warn({reason}, 'clip delivery failed')
            await Promise.resolve().then(() => this.sender.sendText(job.recipient,
                'I couldn’t send clip ' + job.index + ' of ' + job.count + '. Please prepare it again in StatusClear and send the new request.'
            )).catch(() => this.log.warn({reason}, 'clip request help failed'))
        }
        delete job.prepare
        delete job.complete
        delete job.leased
        delete job.caption
        delete job.replyTo
        delete job.meta
        await rm(job.path, { force: true }).catch(() => this.log.warn('clip cleanup failed'))
    }

    async kick() {
        if (this.running) return
        this.running = true
        try {
            while (this.waiting.length) {
                const job = this.waiting[0]
                if (!this.sender.online) {
                    if (Date.now() - job.createdAt > OFFLINE_GIVE_UP_MS) {
                        await this.finish(job, 'failed', 'The HD+ sender is offline right now.')
                        continue
                    }
                    await sleep(3000)
                    continue
                }
                job.status = 'sending'
                try {
                    if (job.prepare && !(await job.prepare())) {
                        // Another worker owns this part, or its receipt already settled.
                        this.jobs.delete(job.id)
                        this.waiting.shift()
                        continue
                    }
                    await this.sender.sendVideo(job.recipient ?? job.jid, job.path, job.meta, job.caption, job.replyTo, job.messageId)
                    await this.finish(job, 'sent')
                    this.log.info({ part: `${job.index}/${job.count}` }, 'clip delivered')
                    if (!job.recipient && job.index === job.count) {
                        await this.sender.sendText(job.jid,
                            job.count > 1
                                ? `✅ Your ${job.count} HD clips are ready. Long-press the first one, tap the others in order, then Forward ↪ → My status.`
                                : '✅ Your HD video is ready. Long-press it → Forward ↪ → My status. Forwarding keeps the full HD quality.'
                        ).catch(() => {})
                    }
                } catch (e) {
                    job.attempts++
                    this.log.warn({ attempt: job.attempts, stage: job.meta ? 'send' : 'restore' }, 'send failed')
                    if (job.attempts >= MAX_ATTEMPTS) {
                        await this.finish(job, 'failed', 'WhatsApp did not accept the video. Try again later.')
                    } else {
                        job.status = 'queued'
                        await sleep(5000)
                        continue
                    }
                }
                await sleep(2000 + Math.random() * 3000)
            }
        } finally {
            this.running = false
        }
    }

    forgetOld() {
        const cutoff = Date.now() - KEEP_FINISHED_MS
        for (const [id, job] of this.jobs) {
            if (job.finishedAt && job.finishedAt < cutoff) this.jobs.delete(id)
        }
    }
}
