// Free Cloudflare cron that keeps the StatusClear HD+ server awake.
export default {
    async scheduled(_event, env, ctx) {
        ctx.waitUntil(fetch(`${env.HD_SERVER_URL}/health`, { headers: { 'User-Agent': 'statusclear-keep-awake' } }))
    },
    // Opening the worker's URL shows the server's health, handy for a quick check.
    async fetch(_req, env) {
        const r = await fetch(`${env.HD_SERVER_URL}/health`)
        return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json' } })
    }
}
