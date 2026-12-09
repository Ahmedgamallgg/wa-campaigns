# WA Campaigns

A self-hosted web app that sends WhatsApp marketing campaigns through an existing
[OpenWA](https://github.com/rmyndharis/OpenWA) gateway. It runs on the server, so campaigns keep
sending while your laptop is off.

- Import numbers from CSV, Excel (.xlsx) or a pasted list. Extra columns become `{{variables}}`.
- Messages support variables, spintax (`{Hi|Hello}`) and one attachment (image, video, audio, document).
- Sends rotate across one or more OpenWA sessions, with random delays, daily caps per number,
  rest breaks, quiet hours, retries and automatic benching of failing sessions.
- Live progress, per-recipient status, CSV export, and an opt-out list (manual, plus automatic on "STOP" replies).

One process serves the UI, the API and the background worker. Data lives in SQLite under `DATA_DIR`.

## Quick start (local, with the mock gateway)

Needs Node 22.13+ (Node 24 recommended; uses the built-in `node:sqlite`).

```sh
npm install
cp .env.example .env          # set ADMIN_PASSWORD, OPENWA_URL=http://localhost:2785, OPENWA_API_KEY=test-key
npm run mock                  # terminal 1: fake OpenWA on :2785 with sessions s1 and s2
npm start                                           # terminal 2 (loads .env)
```

Open http://localhost:3000 and log in with `ADMIN_PASSWORD`.

The mock accepts `X-API-Key: test-key` and injects faults by default (5% random 500s, 3% 429
`SEND_PACING_LIMITED`). Tune it with `MOCK_PORT`, `MOCK_API_KEY`, `MOCK_FAIL_RATE`, `MOCK_429_RATE`,
`MOCK_RETRY_AFTER`, `MOCK_FAIL_SESSION`, or at runtime:

```sh
curl -X POST localhost:2785/__mock/config -H 'Content-Type: application/json' -d '{"failRate":0,"rate429":0}'
curl localhost:2785/__mock/sent      # every accepted send
```

Numbers ending in `99` are reported as not on WhatsApp.

## Dokploy

1. Create a project, then a Compose service (type "Docker Compose") from this repository,
   with compose path `./docker-compose.dokploy.yml`.
2. Environment tab: paste the variables from `.env.example` and fill in `ADMIN_PASSWORD`,
   `SESSION_SECRET`, `OPENWA_API_KEY`, `WEBHOOK_TOKEN`. Set `OPENWA_URL` to the OpenWA service name
   on `dokploy-network` (for example `http://openwa:2785`) or to OpenWA's HTTPS URL.
3. Domains tab: add your domain, service `wa-campaigns`, port `3000`, HTTPS on.
4. Deploy. `/healthz` should answer `ok`.

## AI provider

AI sorts replies and reviews messages before sending. Pick one with `AI_PROVIDER` and set only its key:

| `AI_PROVIDER` | Needs | Default model |
|---|---|---|
| `claude` (default) | `ANTHROPIC_API_KEY` | `claude-opus-5-5` |
| `openai` | `OPENAI_API_KEY` | `gpt-6.2-sol` |
| `opencode` | `OPENCODE_API_KEY` from opencode.ai (paid models only: free ones refuse other apps) | `kimi-k3` |
| `chatgpt` | Your ChatGPT Plus or Pro plan, no API key (below) | `gpt-6.2-sol` |

`AI_MODEL` picks another model. Only message text is sent, never phone numbers or names.

**ChatGPT plan (Sign in with ChatGPT).** OpenAI's sign-in sends you back to `127.0.0.1`, so it runs
on your own computer, not the server:

1. On your computer, in this repository: `npm install`, then `npm run chatgpt-login`. Sign in and allow
   Sadaa to use your plan. It saves `~/.config/sadaa/chatgpt-auth.json`.
2. Copy that file to the server and into the app's data volume as `/app/data/chatgpt-auth.json`
   (for example `scp` it, then `docker cp chatgpt-auth.json <container>:/app/data/`).
3. Set `AI_PROVIDER=chatgpt` and redeploy. Sadaa renews the sign-in itself; if it is ever disconnected,
   repeat steps 1–2.

Usage counts against your plan (Plus has a five-hour limit shared with your other apps); see
ChatGPT Settings → Usage, where you can also disconnect Sadaa. OpenAI offers plan use to open-source and
self-hosted apps; a paid or hosted service for other people needs OpenAI's approval first.

## Docker setup (next to OpenWA)

```sh
docker network create openwa                       # once
docker network connect openwa <openwa-container>   # put OpenWA on the shared network
cp .env.example .env                               # set ADMIN_PASSWORD, SESSION_SECRET, OPENWA_API_KEY, WEBHOOK_TOKEN
# OPENWA_URL=http://<openwa-container>:2785
docker compose up -d --build
```

The compose file publishes no port. Either uncomment `127.0.0.1:3000:3000` and put an HTTPS
reverse proxy in front, or enable the commented Traefik labels. Do not expose the dashboard over plain HTTP.

## STOP replies (opt-out webhook)

Set `WEBHOOK_TOKEN` to a long random value, then register this URL in OpenWA for each sending session
with event `message.received`:

```
https://<host>/webhook/openwa/<WEBHOOK_TOKEN>
```

Use the OpenWA dashboard, or the API:

```sh
curl -X POST "$OPENWA_URL/api/sessions/<sessionId>/webhooks" \
  -H "X-API-Key: $OPENWA_API_KEY" -H 'Content-Type: application/json' \
  -d '{"url":"https://<host>/webhook/openwa/<WEBHOOK_TOKEN>","events":["message.received"]}'
```

If OpenWA reaches the app over the Docker network, `http://wa-campaigns:3000/webhook/openwa/<token>` also works.
Replies of exactly `stop`, `unsubscribe`, `cancel`, `الغاء`, `إلغاء`, `ايقاف` or `توقف` add the sender to the opt-out list.

## Backups

All state is in the `wa_data` volume (`app.db` plus `media/`).

- Online: `docker compose exec wa-campaigns node -e "new (require('node:sqlite').DatabaseSync)('/app/data/app.db').exec(\"VACUUM INTO '/app/data/backup.db'\")"`,
  then copy `backup.db` out with `docker cp`. Or use `sqlite3 app.db ".backup backup.db"` if you have the sqlite3 CLI.
- Offline: `docker compose stop`, copy the volume (for example `docker run --rm -v wa-campaigns_wa_data:/d -v "$PWD":/b alpine tar czf /b/wa_data.tgz -C /d .`), then `docker compose start`.

Don't copy `app.db` alone while the app is running: WAL mode keeps recent writes in `app.db-wal`.

## Safety defaults

The main risk is numbers getting banned. Defaults lean cautious:

- At least 5 s between sends per session; default random delay 25-60 s.
- Daily cap per number (default 150), shared across campaigns. Use 20-30/day for new numbers in their first week.
- Rest break every 40 messages for 10 minutes. Use spintax so messages differ.
- Number check is on by default, so invalid numbers are skipped instead of sent to.
- Add "Reply STOP to unsubscribe" and register the webhook.
- OpenWA's `SEND_PACING_LIMITED` is respected; consider `SEND_PACING_ENABLED=true` in OpenWA as well.
- Sessions with a `restriction` are skipped; sessions that keep failing are benched for `SESSION_TRIP_MINUTES`.
- Use quiet hours: messages at 3 a.m. get reported more.

## Limitations

- Run a single replica. Pacing and benching state is in memory, so two instances would double the send rate.
- The STOP webhook parser is defensive but was written without a captured OpenWA delivery. Confirm
  the `message.received` payload shape against a real delivery before relying on automatic opt-outs.
- Delivery/read receipts, a reply inbox and multiple admins are not included.
