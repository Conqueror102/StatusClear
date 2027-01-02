// All settings come from environment variables (set them on Render, or in a local .env
// loaded by your shell). Nothing secret lives in this repository.
const num = (name, fallback) => {
    const v = Number(process.env[name])
    return Number.isFinite(v) && v > 0 ? v : fallback
}

export const config = {
    port: num('PORT', 8080),
    /** Postgres connection string (Neon etc.). Without it, data lives in memory/files (local testing only). */
    databaseUrl: cleanDatabaseUrl(process.env.DATABASE_URL),
    /** Protects /admin/* (pairing the sender number). Long random string. */
    adminKey: process.env.ADMIN_KEY || '',
    /** The sender (bot) number in international form, digits only, e.g. 2348012345678. */
    pairPhone: (process.env.PAIR_PHONE || '').replace(/\D/g, ''),
    /** HD+ clips one phone may send per day (a 3-minute video at 90 s parts = 2 clips). */
    dailyClipLimit: num('DAILY_CLIP_LIMIT', 20),
    /** Largest clip accepted, in MiB. The app caps HD+ parts at 60 MiB. */
    maxClipMb: num('MAX_CLIP_MB', 64),
    /** Uploads one device may have in progress at once (the apps send parts one by one). */
    uploadsPerDevice: num('UPLOADS_PER_DEVICE', 2),
    /** Combined temporary clip payload limit, excluding database overhead. */
    requestStorageMb: num('REQUEST_STORAGE_MB', 512),
    /** New clips are refused while this many are already waiting to be sent. */
    maxQueuedClips: num('MAX_QUEUED_CLIPS', 60),
    /** Longest clip accepted, in seconds (WhatsApp Status allows 90 s). */
    maxClipSeconds: num('MAX_CLIP_SECONDS', 95),
    /** Connect codes expire after this many minutes. */
    linkTtlMinutes: num('LINK_TTL_MINUTES', 15),
    /** New devices one IP address may register per hour. */
    devicesPerIpPerHour: num('DEVICES_PER_IP_PER_HOUR', 20),
    /** Temporary folder for clips waiting to be sent (wiped on start). */
    dataDir: process.env.DATA_DIR || '/tmp/statusclear',
    /** Local-only auth folder, used when there is no DATABASE_URL. */
    authDir: process.env.AUTH_DIR || './auth',
    logLevel: process.env.LOG_LEVEL || 'info',
    /** Websites allowed to call the API from a browser (the iPhone app at /app/). Comma-separated. */
    webOrigins: (process.env.WEB_ORIGINS || 'https://statusclear.hub2.workers.dev,http://localhost:8765')
        .split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean)
}

/**
 * Accepts the connection string the way people paste it from a dashboard:
 * `DATABASE_URL="postgres://…"`, surrounding quotes, spaces or a trailing newline.
 * Stops with a clear message (never printing the secret) when it still isn't a Postgres URL.
 */
function cleanDatabaseUrl(raw) {
    let v = (raw || '').trim()
    v = v.replace(/^DATABASE_URL\s*=\s*/i, '').trim()
    v = v.replace(/^["']|["']$/g, '').trim()
    if (!v) return ''
    if (!/^postgres(ql)?:\/\/[^@\s]+@[^/\s]+\.[^/\s]+/i.test(v)) {
        console.error('DATABASE_URL is not a valid Postgres connection string. ' +
            'It must look like postgres://user:password@host.example.com:5432/db?sslmode=require ' +
            `(got ${v.length} characters). Fix it in Render → Environment.`)
        process.exit(1)
    }
    return v
}
