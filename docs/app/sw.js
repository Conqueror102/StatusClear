// Keeps the app's own files on the phone so it opens fast, even on a weak connection.
// Pages are fetched fresh when online (so updates arrive), the cache is the fallback.
// Bump VERSION whenever the vendored libraries change.
const VERSION = 'sc-app-5'
const SHELL = [
    './', 'index.html', 'app.js', 'encoder.js', 'editor.css', 'editor.js', 'manifest.json',
    'vendor/mediabunny.min.mjs', 'icons/icon-192.png', 'icons/apple-touch-icon.png'
]

self.addEventListener('install', (e) => {
    e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    )
})

self.addEventListener('fetch', (e) => {
    const url = new URL(e.request.url)
    // Only our own files; the HD+ server and uploads go straight to the network.
    if (e.request.method !== 'GET' || url.origin !== location.origin) return
    const isLib = url.pathname.includes('/vendor/')
    e.respondWith(isLib ? cacheFirst(e.request) : networkFirst(e.request))
})

async function cacheFirst(req) {
    const hit = await caches.match(req)
    if (hit) return hit
    const res = await fetch(req)
    if (res.ok) (await caches.open(VERSION)).put(req, res.clone())
    return res
}

async function networkFirst(req) {
    try {
        const res = await fetch(req)
        if (res.ok) (await caches.open(VERSION)).put(req, res.clone())
        return res
    } catch {
        return (await caches.match(req)) || (await caches.match('index.html'))
    }
}
