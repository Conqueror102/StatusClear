const feedback = {
    invalid_format: 'That video request looks incomplete. Open StatusClear and send the full prefilled “Get video” message without editing it.',
    expired: 'Your 15-minute video link has expired. Prepare the video again in StatusClear and send the new request.',
    unknown: 'I couldn’t find this video ID. Send the latest prefilled message from StatusClear. If that fails, prepare the video again.',
    used: 'That video ID has already been used. Check the earlier video reply in this chat, or prepare it again for a new ID.',
    queued: 'I already have this request. Your video is in the queue. Please wait for the reply here.',
    wrong_account: 'This request belongs to a different WhatsApp account. Open StatusClear and choose the WhatsApp or Business account you linked.',
    link_changed: 'Your WhatsApp link has changed. Reconnect in StatusClear, then prepare the video again.',
    incomplete: 'Some parts have not finished uploading. Wait for StatusClear to finish, then send the request again.',
    failed: 'I couldn’t deliver this video. Check your WhatsApp connection and prepare it again in StatusClear.',
    temporary_error: 'I couldn’t check your request right now. Please resend the same message in a minute.'
}

// Never log incoming text, chat identifiers, request IDs or raw transport errors.
export async function handleRequest(sender, message, text, type) {
    const value = text.trim()
    if (!/^get\s+video\b/i.test(value)) return false
    const {remoteJid:jid,id} = message.key
    if (!id || !['notify','append'].includes(type) || !/@(lid|s\.whatsapp\.net)$/.test(jid)) return true
    const timestamp = Number(message.messageTimestamp)
    if (type === 'append' && (!timestamp || Date.now() - timestamp*1000 > 15*60000)) {
        sender.log.info({reason:'history'},'clip request skipped')
        return true
    }
    const now = Date.now()
    sender.requestEvents ??= new Map()
    const seen = sender.requestEvents
    for (const [k,until] of seen) {
        if (until>now) break
        seen.delete(k)
    }
    const key = jid + ':' + id
    if (seen.has(key)) return true
    if (seen.size >= 5000) seen.delete(seen.keys().next().value)
    seen.set(key,now+15*60000)
    const match = /^get\s+video\s+([a-f0-9]{20})$/i.exec(value)
    let reason = 'invalid_format'
    if (match) {
        try { reason = await sender.onClipRequest(match[1].toLowerCase(),message) }
        catch { reason = 'temporary_error' }
    }
    if (reason !== 'accepted' && !Object.hasOwn(feedback,reason)) reason = 'temporary_error'
    const accepted = reason === 'accepted'
    sender.log.info({accepted,reason},'clip request processed')
    if (!accepted) {
        try {
            await sender.sendText(jid,feedback[reason])
            sender.log.info({reason},'clip request help sent')
        } catch { sender.log.warn({reason},'clip request help failed') }
    }
    return true
}
