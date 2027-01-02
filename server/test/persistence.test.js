import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PgClipRequests } from '../src/pg-requests.js'

// Run with a local PGlite module path. No connection to the application database.
test('encrypted multipart upload survives both restarts, delivers once and cleans up', {skip:!process.env.SC_PGLITE}, async t => {
    const { PGlite } = await import(process.env.SC_PGLITE)
    const db = new PGlite()
    const dir = await mkdtemp(join(tmpdir(),'sc-test-'))
    t.after(async()=> { await db.close(); await rm(dir,{recursive:true,force:true}) })
    await db.exec(`CREATE TABLE devices(token_hash text primary key,jid text);
        CREATE TABLE usage(token_hash text, day date, clips int);
        INSERT INTO devices VALUES('test','fake@lid');
        INSERT INTO usage VALUES('test',current_date,4)`)
    let tail = Promise.resolve()
    const pool = {
        query: (q,params)=>q.includes('CREATE TABLE')?db.exec(q):db.query(q,params),
        connect: async () => {
            const prior=tail
            let release
            tail = new Promise(resolve=>{release=resolve})
            await prior
            return {query:pool.query,release}
        }
    }
    const newApp = async () => {
        const jobs = new Map()
        const queue = {add:job=>jobs.set(job.id,job),get:id=>jobs.get(id)}
        const req = new PgClipRequests(pool,queue,console,{adminKey:'local-test',dataDir:dir,
            maxQueuedClips:8,requestStorageMb:20})
        await req.init()
        await req.sweep()
        return {jobs,req}
    }
    const data=randomBytes(2*1024*1024+765)
    async function upload(req,index,count,requestId) {
        const id=randomBytes(9).toString('base64url')
        const path=join(dir,id+'.mp4')
        await writeFile(path,data)
        const result=await req.hold({id,index,count,path,day:new Date().toISOString().slice(0,10),
            owner:'test',jid:'fake@lid',caption:'test caption',meta:{seconds:5}},requestId,'123')
        await assert.rejects(readFile(path),{code:'ENOENT'})
        return result
    }
    const message={key:{id:'test-message',remoteJid:'test@s.whatsapp.net',remoteJidAlt:'fake@lid'}}
    const first=await newApp()
    const {requestId:id}=await upload(first.req,1,2)
    assert.equal(await first.req.claim(id,message),'incomplete')
    const next=await newApp()
    const ready=await upload(next.req,2,2,id)
    assert.equal(ready.requestId,id)
    assert.equal(await next.req.claim(id,{key:{remoteJid:'other@lid'}}),'wrong_account')
    assert.equal(await next.req.claim('deadbeef',message),'unknown')
    await db.exec("UPDATE devices SET jid='other@lid'")
    assert.equal(await next.req.claim(id,message),'link_changed')
    await db.exec("UPDATE devices SET jid='fake@lid'")
    const response=await Promise.all([next.req.claim(id,message),next.req.claim(id,message)])
    assert.deepEqual(response.sort(),['accepted','queued'])
    const restored=await newApp()
    assert.equal(restored.jobs.size,2)
    for (const job of restored.jobs.values()) {
        assert.equal(await job.prepare(),true)
        assert.equal(await next.jobs.get(job.id).prepare(),false)
        assert.equal(job.caption,'test caption')
        assert.deepEqual(await readFile(job.path),data)
        await job.complete('sent')
    }
    assert.equal(await restored.req.claim(id,message),'used')
    const expired=await upload(restored.req,1,1)
    await db.exec("UPDATE sc_requests SET expires=1 WHERE state='pending'")
    await restored.req.sweep()
    await restored.req.sweep()
    assert.equal(await restored.req.claim(expired.requestId,message),'expired')
    assert.equal((await db.query('SELECT clips FROM usage')).rows[0].clips,3)
    const bad=await upload(restored.req,1,1)
    await restored.req.claim(bad.requestId,message)
    const job=restored.jobs.get(bad.id)
    await db.exec('UPDATE sc_chunks SET data=set_byte(data,0,get_byte(data,0) # 1)')
    await assert.rejects(job.prepare())
    await job.complete('failed')
    assert.equal(await restored.req.claim(bad.requestId,message),'failed')
    assert.equal((await db.query('SELECT clips FROM usage')).rows[0].clips,2)
    assert.equal((await db.query('SELECT * FROM sc_chunks')).rows.length,0)
    assert.equal((await db.query('SELECT * FROM sc_requests WHERE jid IS NOT NULL OR owner IS NOT NULL OR reply IS NOT NULL')).rows.length,0)
})
