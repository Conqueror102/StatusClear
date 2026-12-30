import { drawTitle } from './encoder.js'

const $ = id => document.getElementById(id)
const icons = {
    close: 'M6 6l12 12M6 18L18 6',
    next: 'M4 12h16m-7-7 7 7-7 7',
    play: 'M8 5l11 7-11 7Z',
    pause: 'M8 5v14M16 5v14',
    reset: 'M4 10a8 8 0 1 1 2 8M4 4v6h6',
    trim: 'M8 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM8 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM7.5 8.5 21 20M7.5 15.5 21 4',
    music: 'M9 17V5l12-2v12M9 9l12-2M9 17a3.5 3 0 1 1-7 0 3.5 3 0 1 1 7 0ZM21 15a3.5 3 0 1 1-7 0 3.5 3 0 1 1 7 0Z',
    text: 'M4 7V4h16v3M12 4v16m-4 0h8',
    frame: 'M6 2v14a2 2 0 0 0 2 2h14M2 6h14a2 2 0 0 1 2 2v14',
    caption: 'M5 4h14q2 0 2 2v10q0 2-2 2H9l-5 3v-3q-2 0-2-2V6q0-2 3-2ZM7 9h10M7 13h6'
}
function icon(el, key) {
    el.querySelector('svg')?.remove()
    const fill = key === 'play' ? 'currentColor' : 'none'
    el.insertAdjacentHTML('afterbegin', '<svg aria-hidden="true" viewBox="0 0 24 24" fill="' + fill +
        '" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"><path d="' + icons[key] + '"/></svg>')
}
document.querySelectorAll('[data-icon]').forEach(el => icon(el, el.dataset.icon))

const clock = t => Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0')
const tools = Array.from($('tools').children)
const music = new Audio()
let musicUrl, previewUrl, media, sampler, state, splitSeconds
let playing = false
let position = 0
let startedAt = 0
let animation

function select(name) {
    tools.forEach(el => el.setAttribute('aria-pressed', String(name === el.dataset.icon)))
    document.querySelectorAll('[data-panel]').forEach(el => el.hidden = name !== el.dataset.panel)
}
tools.forEach(btn => btn.onclick = () => select(btn.dataset.icon))

function updateTime(time) {
    position = time
    $('currentTime').textContent = clock(Math.max(0, time - state.edits.start))
    $('playhead').style.left = (time / state.info.seconds * 100) + '%'
}

export function pausePreview() {
    playing = false
    media?.pause?.()
    music.pause()
    cancelAnimationFrame(animation)
    icon($('playBtn'), 'play')
    $('playBtn').ariaLabel = 'Play selection'
}

function seek(t) {
    if (state.info.kind === 'video') media.currentTime = t
    updateTime(t)
}

function tick() {
    if (!playing) return
    const t = state.info.kind === 'video' ? media.currentTime : (performance.now() - startedAt) / 1000
    if (t >= state.edits.end || media.ended) {
        pausePreview()
        seek(state.edits.start)
        return
    }
    updateTime(t)
    animation = requestAnimationFrame(tick)
}

$('playBtn').onclick = () => {
    if (playing) return pausePreview()
    const { start, end } = state.edits
    if (position >= end - 0.2 || position < start) seek(start)
    startedAt = performance.now() - position * 1000
    playing = true
    icon($('playBtn'), 'pause')
    $('playBtn').ariaLabel = 'Pause selection'
    if (media instanceof HTMLVideoElement) {
        media.muted = !!state.edits.music
        media.play().catch(pausePreview)
    }
    if (state.edits.music && !(position - start >= music.duration)) {
        music.currentTime = position - start
        music.play().catch(() => { $('songName').textContent = 'Cannot preview this track. Choose another.' })
    }
    tick()
}

function setMusic(file) {
    pausePreview()
    if (musicUrl) URL.revokeObjectURL(musicUrl)
    music.removeAttribute('src')
    if (file) music.src = musicUrl = URL.createObjectURL(file)
    state.edits.music = file
    $('songName').textContent = file?.name || 'Choose music from device'
    $('removeMusic').hidden = !file
    $('music').value = ''
    update()
}
$('music').onchange = e => setMusic(e.target.files[0] || null)
$('removeMusic').onclick = () => setMusic(null)

function update() {
    const { info, edits } = state
    const title = $('previewBox').querySelector('canvas')
    const ctx = title.getContext('2d')
    ctx.clearRect(0, 0, title.width, title.height)
    drawTitle(ctx, edits)
    Array.from($('placement').children).forEach((btn, i) => btn.setAttribute('aria-pressed', String(edits.placement === i)))
    $('trimStart').value = edits.start
    $('trimEnd').value = edits.end
    $('selection').style.left = 'calc((100% - 32px) * ' + edits.start / info.seconds + ')'
    $('selection').style.right = 'calc((100% - 32px) * ' + (1 - edits.end / info.seconds) + ')'
    $('startTime').value = edits.start.toFixed(1) + 's'
    $('endTime').value = edits.end.toFixed(1) + 's'
    const seconds = edits.end - edits.start
    $('length').textContent = seconds.toFixed(1) + 's selected'
    $('totalTime').textContent = clock(seconds)
    state.clips = splitSeconds(seconds)
    $('pvTitle').textContent = state.clips + (state.clips === 1 ? ' HD clip' : ' HD clips')
    $('pvSub').textContent = seconds.toFixed(1) + 's · 1080 × 1920'
    $('fitBtn').setAttribute('aria-pressed', String(!state.fill))
    $('fillBtn').setAttribute('aria-pressed', String(state.fill))
    $('frameHint').textContent = state.fill ? 'Fills the screen by cropping the edges.' : 'Keeps the entire picture in the frame.'
    $('previewBox').classList.toggle('fill', state.fill)
    $('captionCount').textContent = $('caption').value.length + ' / 500'
    const changed = [edits.start > 0 || edits.end < info.seconds, edits.music, edits.text, state.fill, $('caption').value]
    tools.forEach((btn, i) => btn.classList.toggle('changed', !!changed[i]))
    $('resetEdit').disabled = !changed.some(Boolean)
}

function trim(fromStart, value) {
    pausePreview()
    const { edits, info } = state
    if (fromStart) edits.start = Math.max(0, Math.min(value, edits.end - 1))
    else edits.end = Math.min(info.seconds, Math.max(value, edits.start + 1))
    seek(fromStart ? edits.start : edits.end - 0.08)
    update()
}
const strip = $('strip')
let drag
strip.onpointerdown = e => {
    const box = $('selection').getBoundingClientRect()
    const left = Math.abs(e.clientX - box.left - 8)
    const right = Math.abs(e.clientX - box.right + 8)
    drag = Math.min(left, right) <= 22 ? (left < right ? 'start' : 'end') : 'scrub'
    strip.setPointerCapture(e.pointerId)
    strip.onpointermove(e)
}
strip.onpointermove = e => {
    if (!strip.hasPointerCapture(e.pointerId)) return
    const { edits, info } = state
    const bounds = strip.getBoundingClientRect()
    const x = e.clientX - bounds.left
    if (drag === 'scrub') {
        pausePreview()
        seek(Math.min(edits.end - 0.04, Math.max(edits.start, x / bounds.width * info.seconds)))
    } else {
        trim(drag === 'start', (x - (drag === 'start' ? 8 : 24)) / (bounds.width - 32) * info.seconds)
    }
}
$('trimStart').oninput = e => trim(true, Number(e.target.value))
$('trimEnd').oninput = e => trim(false, Number(e.target.value))
$('titleText').oninput = e => { state.edits.text = e.target.value; update() }
$('caption').oninput = update
Array.from($('placement').children).forEach((btn, i) => {
    btn.onclick = () => { state.edits.placement = i; update() }
})
$('fitBtn').onclick = () => { state.fill = false; update() }
$('fillBtn').onclick = () => { state.fill = true; update() }

function drawCover(ctx, source, width, height, fill) {
    const sw = source.videoWidth || source.naturalWidth
    const sh = source.videoHeight || source.naturalHeight
    if (!sw || !sh) return
    const ratio = (fill ? Math.max : Math.min)(width / sw, height / sh)
    ctx.drawImage(source, (width - sw * ratio) / 2, (height - sh * ratio) / 2, sw * ratio, sh * ratio)
}

function filmstrip() {
    const ctx = $('frames').getContext('2d')
    ctx.clearRect(0, 0, 880, 136)
    const video = document.createElement('video')
    sampler = video
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    let i = 0
    const next = () => { video.currentTime = state.info.seconds * (i + 0.5) / 10 }
    video.onloadedmetadata = next
    video.onseeked = () => {
        if (sampler !== video) return
        ctx.save()
        ctx.translate(i * 88, 0)
        ctx.beginPath()
        ctx.rect(0, 0, 88, 136)
        ctx.clip()
        drawCover(ctx, video, 88, 136, true)
        ctx.restore()
        if (++i < 10) next()
        else video.removeAttribute('src')
    }
    video.src = previewUrl
}

$('reviewBtn').onclick = () => {
    pausePreview()
    const ctx = $('cover').getContext('2d')
    ctx.clearRect(0, 0, 144, 256)
    drawCover(ctx, media, 144, 256, state.fill)
    ctx.drawImage($('previewBox').querySelector('canvas'), 0, 0, 144, 256)
    $('captionPreview').textContent = $('caption').value
    $('review').showModal()
}
$('closeReview').onclick = () => $('review').close()
$('resetEdit').onclick = () => {
    if (!confirm('Reset all edits to the original?')) return
    state.edits = { start: 0, end: state.info.seconds, placement: 1, text: '', music: null }
    state.fill = false
    $('caption').value = ''
    $('titleText').value = ''
    setMusic(null)
    seek(0)
}

export function renderEditor(model, countParts) {
    pausePreview()
    state = model
    splitSeconds = countParts
    const { info } = state
    if (previewUrl) URL.revokeObjectURL(previewUrl)
    previewUrl = URL.createObjectURL(state.file)
    const video = info.kind === 'video'
    media = document.createElement(video ? 'video' : 'img')
    if (video) Object.assign(media, { playsInline: true, preload: 'auto' })
    media.src = previewUrl
    const title = document.createElement('canvas')
    title.width = 1080
    title.height = 1920
    $('previewBox').replaceChildren(media, title)
    $('previewBox').onclick = () => $('playBtn').click()
    $('editTitle').textContent = video ? 'Edit video' : 'Edit photo'
    tools[0].hidden = !video || info.seconds <= 1
    select(tools[0].hidden ? 'text' : 'trim')
    if (!tools[0].hidden) filmstrip()
    setMusic(null)
    updateTime(0)
}
document.addEventListener('visibilitychange', () => { if (document.hidden) pausePreview() })
