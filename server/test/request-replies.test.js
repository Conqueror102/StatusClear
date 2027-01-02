import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Sender } from '../src/whatsapp.js'
import { Queue } from '../src/queue.js'

test('WhatsApp replies explain each rejected request and logs exclude identifiers', async () => {
    const logs=[], texts=[]
    const record=(...args)=>logs.push(args)
    const sender=new Sender({}, {info:record,warn:record,error:record})
    const jid='999000222111@s.whatsapp.net'
    sender.sock={sendMessage:async(to,content)=>{assert.equal(to,jid);texts.push(content.text)}}
    const value='aabbccddeeff12345678'
    const incoming=(id,text='Get video '+value,extra={})=>sender.onMessages({
        type:'notify',messages:[{key:{remoteJid:jid,id},message:{conversation:text},...extra}]})
    for(const reason of ['wrong_account','expired','used','unknown','link_changed','incomplete','queued','failed','temporary_error','invalid_format']){
        sender.onClipRequest=async id=>{
            if(reason==='temporary_error') throw Error(jid+value)
            assert.equal(id,value)
            return reason
        }
        const n=texts.length
        await incoming('msg-'+reason,reason==='invalid_format'?'Get video aa':undefined)
        assert.equal(texts.length,n+1)
        assert.ok(logs.some(([obj,msg])=>msg==='clip request processed' && obj.reason===reason && !obj.accepted))
        assert.ok(texts.at(-1).length>45)
    }
    assert.equal(new Set(texts).size,10)
    sender.onClipRequest=async()=> 'accepted'
    await incoming('accepted')
    await incoming('random','Hi')
    await incoming('msg-expired')
    await incoming('from-me',undefined,{key:{remoteJid:jid,id:'id',fromMe:true}})
    await incoming('group',undefined,{key:{remoteJid:'test@g.us',id:'id'}})
    assert.equal(texts.length,10)
    assert.ok(logs.some(([obj])=>obj.accepted===true))
    for (const secret of [jid,value,'999000222111','msg-expired'])assert.ok(!JSON.stringify(logs).includes(secret))
})

test('a permanent send failure returns actionable WhatsApp help and settles the job', async()=>{
    let result,reply
    const q=new Queue({online:true,sendText:async(_,text)=>{reply=text}}, {warn:()=>{}})
    const job={path:'nonexistent-test-media',index:1,count:1,recipient:'fake@lid',complete:async status=>{result=status}}
    q.waiting.push(job)
    await q.finish(job,'failed')
    assert.equal(result,'failed')
    assert.match(reply,/prepare it again/)
})
