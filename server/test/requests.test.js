import assert from 'node:assert/strict'
import { test } from 'node:test'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClipRequests } from '../src/requests.js'

const device = { jid: 'owner@lid' }
const message = { key: { remoteJid: device.jid } }
const first = { index: 1, count: 2, owner: 'device', jid: device.jid, day: 'today' }

test('only the linked chat can collect a complete upload, once and in order', async () => {
    const sent = []
    const requests = new ClipRequests({ getDevice: async () => device }, { add: job => sent.push(job) })
    const { requestId, waLink } = requests.hold(first, undefined, '123')
    assert.equal(waLink, null)
    assert.equal(await requests.claim(requestId, message), 'incomplete')
    const last = { ...first, index: 2 }
    assert.equal(requests.hold({ ...last, owner: 'another-device' }, requestId, '123'), null)
    const ready = requests.hold(last, requestId, '123')
    assert.equal(new URL(ready.waLink).searchParams.get('text'), 'Get video ' + requestId)
    assert.equal(await requests.claim(requestId, { key: { remoteJid: 'other@lid' } }), 'wrong_account')
    assert.equal(sent.length, 0)
    const claims = await Promise.all([requests.claim(requestId, message), requests.claim(requestId, message)])
    assert.equal(claims.filter(r => r === "accepted").length, 1)
    assert.deepEqual(sent.map(job => job.index), [1, 2])
    assert.ok(sent.every(job => job.replyTo === message))
    assert.equal(requests.size, 0)
})

test('relinking invalidates the request and expiry removes the file and refunds the upload', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'statusclear-'))
    t.after(() => rm(folder, { recursive: true, force: true }))
    const path = join(folder, 'clip.mp4')
    await writeFile(path, '')
    const refunds = []
    const requests = new ClipRequests({
        getDevice: async () => ({ jid: 'new@lid' }),
        releaseClip: async (...args) => refunds.push(args)
    }, { add: () => assert.fail('unexpected delivery') })
    const { requestId } = requests.hold({ ...first, path, count: 1 }, undefined, '123')
    assert.equal(await requests.claim(requestId, message), 'link_changed')
    await requests.expire(requestId)
    await requests.expire(requestId)
    await assert.rejects(access(path), { code: 'ENOENT' })
    assert.deepEqual(refunds, [[first.owner, first.day]])
    assert.equal(requests.size, 0)
})
