// StatusClear for iPhone (PWA). Same HD+ flow as the Android app:
// connect WhatsApp once → pick → make full-HD clips here → upload → the bot sends them to
// the person's chat → they forward them to My status.
import { CancelledError, inspect, makeClips, needsFraming, partStarts, unsupportedReason } from './encoder.js'

const SERVER = 'https://statusclear-hd-46vd.onrender.com'
const $ = (id) => document.getElementById(id)
const screens = ['install', 'unsupported', 'home', 'preview', 'working', 'done', 'failed']

// ---------------------------------------------------------------- storage

const store = {
    get(k) { try { return localStorage.getItem('sc.' + k) } catch { return null } },
    set(k, v) { try { v == null ? localStorage.removeItem('sc.' + k) : localStorage.setItem('sc.' + k, v) } catch { /* private mode */ } }
}
const partSeconds = () => Number(store.get('partSeconds')) || 90

// ---------------------------------------------------------------- server

class HdError extends Error {
    constructor(message, status = 0) { super(message); this.status = status }
}

async function api(method, path, { auth = true } = {}) {
    const headers = { Accept: 'application/json' }
    if (auth) {
        const token = store.get('token')
        if (!token) throw new HdError('Connect WhatsApp first.', 401)
        headers.Authorization = 'Bearer ' + token
    }
    let res
    try {
        // Render's free plan can take ~30 s to wake up.
        res = await fetch(SERVER + path, { method, headers, signal: AbortSignal.timeout?.(60_000) })
    } catch {
        throw new HdError('Couldn\'t reach StatusClear HD+. Check your internet connection.')
    }
    if (res.status === 204) return {}
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new HdError(json.error || `HD+ is unavailable right now (error ${res.status}).`, res.status)
    return json
}

function rememberBot(waLink) {
    const m = /wa\.me\/(\d+)/.exec(waLink || '')
    if (m) store.set('bot', m[1])
}
const chatLink = () => store.get('bot') ? `https://wa.me/${store.get('bot')}` : 'https://wa.me/'

/** Uploads one clip with progress (fetch can't report upload progress). Returns the clip id. */
function upload(blob, index, count, onProgress, isCancelled) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', SERVER + '/api/clips')
        xhr.setRequestHeader('Authorization', 'Bearer ' + store.get('token'))
        xhr.setRequestHeader('Content-Type', 'video/mp4')
        xhr.setRequestHeader('X-Clip-Index', String(index))
        xhr.setRequestHeader('X-Clip-Count', String(count))
        xhr.timeout = 180_000
        const tick = setInterval(() => { if (isCancelled()) xhr.abort() }, 300)
        xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total) }
        xhr.onload = () => {
            clearInterval(tick)
            let j = {}
            try { j = JSON.parse(xhr.responseText || '{}') } catch { /* not json */ }
            if (xhr.status >= 200 && xhr.status < 300 && j.id) resolve(j.id)
            else reject(new HdError(j.error || `HD+ is unavailable right now (error ${xhr.status}).`, xhr.status))
        }
        xhr.onerror = xhr.ontimeout = () => { clearInterval(tick); reject(new HdError('The upload stopped. Check your internet connection and try again.')) }
        xhr.onabort = () => { clearInterval(tick); reject(new CancelledError()) }
        xhr.send(blob)
    })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------- state

const state = {
    linked: store.get('linked') === '1',
    code: null,
    file: null,
    info: null,
    fill: false,
    cancelled: false,
    clips: 0
}

function show(name) {
    for (const s of screens) $(s).hidden = s !== name
    $('settingsBtn').hidden = name !== 'home'
    window.scrollTo(0, 0)
}

function setHdError(msg) {
    $('hdErr').hidden = !msg
    $('hdErr').textContent = msg ? '⚠ ' + msg : ''
}

function renderHd(me) {
    const waiting = !state.linked && state.code
    $('hdNew').hidden = state.linked || !!waiting
    $('hdWaiting').hidden = !waiting
    $('hdOn').hidden = !state.linked
    $('hdSub').textContent = state.linked
        ? (me?.clipsPerDay ? `Connected · ${me.clipsToday} of ${me.clipsPerDay} clips used today` : 'Connected to your WhatsApp')
        : waiting ? 'Waiting for your message…' : 'Full-HD Status, delivered to your WhatsApp'
    for (const t of ['videoTile', 'photoTile']) $(t).classList.toggle('off', !state.linked)
    $('disconnectBtn').hidden = !store.get('token')
    $('videoHint').textContent = `Long videos are split into ${partSeconds()}-second clips`
}

async function refreshMe() {
    if (!store.get('token')) return renderHd()
    try {
        const me = await api('GET', '/api/devices/me')
        state.linked = !!me.linked
        store.set('linked', me.linked ? '1' : null)
        if (me.linked) state.code = null
        setHdError(null)
        renderHd(me)
    } catch (e) {
        if (e.status === 401) { store.set('token', null); store.set('linked', null); state.linked = false }
        renderHd()
    }
}

// ---------------------------------------------------------------- connect

$('connectBtn').onclick = () => { $('consent').hidden = false }
$('consentNo').onclick = () => { $('consent').hidden = true }
$('consentOk').onclick = async () => {
    $('consent').hidden = true
    $('connectBtn').disabled = true
    $('connectBtn').textContent = 'Connecting…'
    setHdError(null)
    try {
        let j
        if (store.get('token')) {
            try { j = await api('POST', '/api/devices/me/code') } catch (e) {
                if (e.status !== 401) throw e
                store.set('token', null)
            }
        }
        if (!j) {
            j = await api('POST', '/api/devices', { auth: false })
            store.set('token', j.token)
        }
        rememberBot(j.waLink)
        state.code = j.code
        $('codeText').textContent = j.code
        // A real link the person taps: iOS only opens WhatsApp from a tap, not from code after a wait.
        $('openWa').href = j.waLink || chatLink()
        renderHd()
    } catch (e) {
        setHdError(e.message)
    } finally {
        $('connectBtn').disabled = false
        $('connectBtn').textContent = 'Connect WhatsApp'
    }
}
$('cancelConnect').onclick = () => { state.code = null; renderHd() }

// While waiting for the "Connect SC-…" message, check whenever they come back, and every few seconds.
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.code) refreshMe() })
setInterval(() => { if (!document.hidden && state.code && !state.linked) refreshMe() }, 4000)

// ---------------------------------------------------------------- settings

$('settingsBtn').onclick = () => {
    for (const b of $('partSeg').children) b.setAttribute('aria-pressed', String(Number(b.dataset.s) === partSeconds()))
    $('settings').hidden = false
}
$('settingsClose').onclick = () => { $('settings').hidden = true; renderHd() }
$('partSeg').onclick = (e) => {
    const s = e.target.dataset?.s
    if (!s) return
    store.set('partSeconds', s)
    for (const b of $('partSeg').children) b.setAttribute('aria-pressed', String(b.dataset.s === s))
}
$('disconnectBtn').onclick = async () => {
    if (!confirm('Disconnect HD+? StatusClear will forget your WhatsApp chat. You can connect again any time.')) return
    await api('DELETE', '/api/devices/me').catch(() => {})
    store.set('token', null); store.set('linked', null)
    state.linked = false; state.code = null
    $('settings').hidden = true
    renderHd()
}

// ---------------------------------------------------------------- pick + preview

async function picked(input) {
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    if (!state.linked) {
        setHdError('Connect WhatsApp first: tap "Connect WhatsApp" below.')
        $('hdCard').scrollIntoView({ behavior: 'smooth', block: 'center' })
        return
    }
    state.file = file
    state.fill = false
    try {
        state.info = await inspect(file)
    } catch (e) {
        return fail(e.message || 'This file can\'t be opened. Try another one.', false)
    }
    renderPreview()
    show('preview')
}
for (const id of ['pickVideo', 'pickPhoto']) {
    $(id).onchange = (e) => picked(e.target)
    // Not connected yet: don't open the picker, point at "Connect WhatsApp" instead.
    $(id).onclick = (e) => {
        if (state.linked) return
        e.preventDefault()
        setHdError('Connect WhatsApp first, then pick your video.')
        $('hdCard').scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
}

let previewUrl = null
function renderPreview() {
    const { file, info } = state
    if (previewUrl) URL.revokeObjectURL(previewUrl)
    previewUrl = URL.createObjectURL(file)
    const box = $('previewBox')
    box.innerHTML = ''
    const el = document.createElement(info.kind === 'photo' ? 'img' : 'video')
    el.src = previewUrl
    if (info.kind === 'video') Object.assign(el, { muted: true, playsInline: true, loop: true, autoplay: true, controls: false })
    box.appendChild(el)
    box.classList.toggle('fill', state.fill)

    const parts = info.kind === 'video' ? partStarts(info.seconds, partSeconds()).length : 1
    state.clips = parts
    $('pvTitle').textContent = info.kind === 'photo' ? 'Photo → 5-second HD Status' : (parts > 1 ? `${parts} clips` : '1 clip')
    $('pvSub').textContent = info.kind === 'photo'
        ? '1080×1920 · full HD'
        : `${Math.round(info.seconds)} s · 1080×1920 · full HD` + (parts > 1 ? ` · ${partSeconds()} s each` : '')
    $('framing').hidden = !needsFraming(info.width, info.height)
    $('fitBtn').setAttribute('aria-pressed', String(!state.fill))
    $('fillBtn').setAttribute('aria-pressed', String(state.fill))
}
$('fitBtn').onclick = () => { state.fill = false; renderPreview() }
$('fillBtn').onclick = () => { state.fill = true; renderPreview() }
$('backBtn').onclick = () => show('home')

// ---------------------------------------------------------------- make + send

let wakeLock = null
async function keepAwake(on) {
    try {
        if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen')
        else { await wakeLock?.release(); wakeLock = null }
    } catch { /* not allowed: the on-screen note covers it */ }
}

function progress(p, title, sub = '') {
    const pct = Math.max(0, Math.min(100, Math.floor(p * 100)))
    $('pct').textContent = pct + '%'
    $('barFill').style.width = pct + '%'
    $('workTitle').textContent = title
    $('workSub').textContent = sub
    document.title = `${pct}% · StatusClear`
}

async function run() {
    state.cancelled = false
    const isCancelled = () => state.cancelled
    show('working')
    progress(0, 'Making it full HD…')
    keepAwake(true)
    try {
        // 0–60 %: encode here. 60–95 %: upload. 95–100 %: the bot sends it.
        const clips = await makeClips(state.file, {
            fill: state.fill,
            partSeconds: partSeconds(),
            isCancelled,
            onProgress: (p, i, n) => progress(p * 0.6, n > 1 ? `Making clip ${i} of ${n} full HD…` : 'Making it full HD…')
        })
        const ids = []
        for (let i = 0; i < clips.length; i++) {
            const id = await upload(clips[i].blob, i + 1, clips.length, (p) => {
                progress(0.6 + 0.35 * (i + p) / clips.length,
                    clips.length > 1 ? `Sending clip ${i + 1} of ${clips.length} to WhatsApp` : 'Sending to WhatsApp',
                    `${(clips[i].blob.size / 1048576).toFixed(1)} MB`)
            }, isCancelled)
            ids.push(id)
        }
        const deadline = Date.now() + 15 * 60_000
        for (;;) {
            if (isCancelled()) throw new CancelledError()
            const states = await Promise.all(ids.map((id) => api('GET', '/api/clips/' + id)))
            const bad = states.find((s) => s.status === 'failed')
            if (bad) throw new HdError(bad.error || 'WhatsApp didn\'t accept the video. Try again.')
            const sent = states.filter((s) => s.status === 'sent').length
            if (sent === ids.length) break
            const ahead = states.find((s) => s.status === 'queued')?.position || 0
            progress(0.95 + 0.05 * sent / ids.length, ahead > 1 ? `In line… (${ahead} ahead)` : 'Delivering to your WhatsApp…')
            if (Date.now() > deadline) throw new HdError('WhatsApp is taking too long. Check the StatusClear chat in a few minutes.')
            await sleep(2000)
        }
        progress(1, 'Delivered')
        showDone(ids.length)
    } catch (e) {
        if (e instanceof CancelledError) { show('preview'); return }
        console.error(e)
        if (e.status === 401) { store.set('linked', null); state.linked = false }
        const left = document.visibilityState === 'hidden' || pausedWhileWorking
        fail(left ? 'It stopped because StatusClear was in the background. Keep it open until it\'s sent, then try again.'
            : (e.message || 'Something went wrong. Try again.'), true)
    } finally {
        keepAwake(false)
        document.title = 'StatusClear'
        pausedWhileWorking = false
    }
}
let pausedWhileWorking = false
document.addEventListener('visibilitychange', () => {
    if (document.hidden && !$('working').hidden) pausedWhileWorking = true
    if (!document.hidden && wakeLock === null && !$('working').hidden) keepAwake(true)
})

$('sendBtn').onclick = run
$('cancelWork').onclick = () => { state.cancelled = true; $('workTitle').textContent = 'Stopping…' }

// ---------------------------------------------------------------- donate
// The donate link lives in the website's version.json ("donateUrl"), the same file the
// Android app reads. While it's empty, nothing about donating is shown.

let donateUrl = null
async function loadDonate() {
    try {
        const j = await (await fetch('/version.json', { cache: 'no-cache' })).json()
        donateUrl = typeof j.donateUrl === 'string' && j.donateUrl.startsWith('https://') ? j.donateUrl : null
    } catch { donateUrl = null }
    for (const a of document.querySelectorAll('.donate-link')) {
        a.href = donateUrl || '#'
        a.onclick = () => store.set('nudged', '1')
    }
    $('supportCard').hidden = !donateUrl
    $('settingsDonate').hidden = !donateUrl
}
const shouldNudge = () => !!donateUrl && Number(store.get('made') || 0) >= 5 && store.get('nudged') !== '1'
$('nudgeNo').onclick = () => { store.set('nudged', '1'); $('nudge').hidden = true }

function showDone(n) {
    store.set('made', String(Number(store.get('made') || 0) + 1))
    $('nudge').hidden = !shouldNudge()
    $('doneSub').textContent = n > 1 ? `${n} HD+ clips in the StatusClear chat` : 'In the StatusClear chat, in full HD'
    const steps = [
        ['Open the StatusClear chat', 'Tap "Open chat" below.'],
        n > 1 ? ['Long-press the first clip', 'Then tap the others, in order.'] : ['Long-press the video', 'Wait for it to finish downloading first.'],
        ['Tap Forward ↪, choose My status', 'Then tap Send.']
    ]
    $('forwardSteps').innerHTML = steps.map(([b, s], i) =>
        `<li><span class="n">${i + 1}</span><b>${b}</b><span>${s}</span></li>`).join('')
    $('openChat').href = chatLink()
    show('done')
}
$('anotherBtn').onclick = () => { show('home'); refreshMe() }

let canRetry = false
function fail(msg, retry) {
    canRetry = retry
    $('failText').textContent = msg
    $('retryBtn').hidden = !retry
    show('failed')
}
$('retryBtn').onclick = () => { if (canRetry && state.file) run() }
$('failBack').onclick = () => { show('home'); refreshMe() }

// ---------------------------------------------------------------- start

const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches

$('skipInstall').onclick = () => { store.set('skipInstall', '1'); start() }

async function start() {
    const why = await unsupportedReason()
    if (why) { $('unsupportedText').textContent = why; return show('unsupported') }
    show('home')
    renderHd()
    refreshMe()
    loadDonate()
}

if (isIos && !standalone && store.get('skipInstall') !== '1') {
    $('notSafari').hidden = !/CriOS|FxiOS|EdgiOS/.test(navigator.userAgent)
    show('install')
} else {
    start()
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {})
