# StatusClear HD+ server

Optional companion to the StatusClear app. The app encodes an HD clip on the phone and
uploads it here; this server sends it into the user's WhatsApp chat from a StatusClear
sender number. Videos that *arrive* in a chat skip the WhatsApp app's upload compression,
so the user can post a sharper Status.

> ⚠️ The sender uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial
> WhatsApp Web client. WhatsApp can restrict or ban the **sender** number (never the users).
> Use a spare SIM, never your personal number. If it gets banned, pair a new one.

## How it works

1. The app calls `POST /api/devices`, gets a private token and a code like `SC-7Q2K9M`,
   and opens WhatsApp with `Connect SC-7Q2K9M` typed to the sender number.
2. The user taps Send. The sender links that chat to the token and replies "✅ connected".
3. For each clip, the app calls `POST /api/clips` (raw `video/mp4` body). The server
   checks it (H.264 MP4, ≤ 95 s, ≤ 64 MB, daily limit), makes a thumbnail with ffmpeg and
   queues it. The queue sends one clip at a time with short pauses.
4. Clips are deleted as soon as they are delivered or fail. The database holds only:
   the WhatsApp login, a hash of each device token, the chat it is linked to, and a daily
   clip count.

## Deploy on Render (free) + Neon (free)

1. **Neon** (neon.tech) → new project → copy the connection string
   (`postgresql://…?sslmode=require`).
2. **Render** (render.com) → New → **Blueprint** → pick the StatusClear GitHub repo.
   It reads `render.yaml` and creates the `statusclear-hd` service.
   Fill in `DATABASE_URL` (from Neon) and `PAIR_PHONE` (the spare SIM's number, digits
   only, e.g. `2348012345678`). `ADMIN_KEY` is generated for you (see the service's
   *Environment* tab).
3. **Pair the sender number.** Open
   `https://<your-service>.onrender.com/admin/pair?key=<ADMIN_KEY>`.
   It shows an 8-character code. On the spare phone: WhatsApp → Settings → Linked devices
   → Link a device → *Link with phone number instead* → enter the code. Codes expire fast;
   reload the page for a new one. The login is saved in Neon, so restarts don't unlink it.
4. **Keep it awake.** Render's free plan sleeps after 15 minutes without traffic. In the
   GitHub repo: Settings → Secrets and variables → Actions → *Variables* → add
   `HD_SERVER_URL` = `https://<your-service>.onrender.com`. The *Keep HD+ server awake*
   workflow then pings `/health` every 10 minutes.
5. Check `https://<your-service>.onrender.com/admin/status?key=<ADMIN_KEY>`; it should
   say `"whatsapp": "open"`.

## Run locally

```bash
cd server
npm install
PAIR_PHONE=2348012345678 ADMIN_KEY=dev node src/index.js
# then open http://localhost:8080/admin/pair?key=dev
```

Without `DATABASE_URL` the login is kept in `./auth` and devices live in memory.
You need `ffmpeg`/`ffprobe` on your PATH for uploads.

## Settings (environment variables)

| Name | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | — | Postgres connection string (required on Render) |
| `PAIR_PHONE` | — | Sender number, digits only |
| `ADMIN_KEY` | — | Protects `/admin/*` |
| `DAILY_CLIP_LIMIT` | 20 | HD+ clips per phone per day |
| `MAX_CLIP_MB` | 64 | Largest clip accepted |
| `MAX_CLIP_SECONDS` | 95 | Longest clip accepted |
| `UPLOADS_PER_DEVICE` | 2 | Uploads one phone may have in progress at once |
| `MAX_QUEUED_CLIPS` | 60 | New clips are refused while this many wait to be sent |
| `LINK_TTL_MINUTES` | 15 | How long a connect code works |
| `DEVICES_PER_IP_PER_HOUR` | 20 | New connections per network per hour |
