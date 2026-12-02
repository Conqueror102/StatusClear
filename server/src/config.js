// All settings come from environment variables (set them on Render, or in a local .env
// loaded by your shell). Nothing secret lives in this repository.
const num = (name, fallback) => {
    const v = Number(process.env[name])
    return Number.isFinite(v) && v > 0 ? v : fallback
}

export const config = {
    port: num('PORT', 8080),
    /** Postgres connection string (Neon etc.). Without it, data lives in memory/files (local testing only). */
    databaseUrl: process.env.DATABASE_URL || '',
    /** Protects /admin/* (pairing the sender number). Long random string. */
    adminKey: process.env.ADMIN_KEY || '',
    /** The sender (bot) number in international form, digits only, e.g. 2348012345678. */
    pairPhone: (process.env.PAIR_PHONE || '').replace(/\D/g, ''),
    /** HD+ clips one phone may send per day (a 3-minute video at 90 s parts = 2 clips). */
    dailyClipLimit: num('DAILY_CLIP_LIMIT', 20),
    /** Largest clip accepted, in MB. 90 s at ~3.8 Mbps is ~43 MB. */
    maxClipMb: num('MAX_CLIP_MB', 64),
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
    logLevel: process.env.LOG_LEVEL || 'info'
}
