<p align="center">
  <img src="public/favicon.svg" width="72" height="72" alt="">
</p>
<h1 align="center">Sadaa · صدى</h1>
<p align="center">
  Self-hosted WhatsApp campaigns from your own numbers, with one inbox for every reply.<br>
  Built for Arabic and English, sending at a pace that keeps numbers safe.
</p>
<p align="center">
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-18181B"></a>
  <img alt="Node 22.13+" src="https://img.shields.io/badge/node-22.13%2B-18181B">
  <img alt="SQLite, no other database" src="https://img.shields.io/badge/database-SQLite-18181B">
  <img alt="AI: Claude, OpenAI, ChatGPT plan or OpenCode" src="https://img.shields.io/badge/AI-Claude%20%7C%20OpenAI%20%7C%20ChatGPT%20%7C%20OpenCode-18181B">
</p>

<p align="center">
  <img src="docs/screenshots/today.png" alt="The Today page: messages sent per hour, replies that need you, and the campaign sending now">
</p>

Sadaa sends WhatsApp campaigns through an [OpenWA](https://github.com/rmyndharis/OpenWA) gateway that
you run yourself. It runs on your server, so campaigns keep sending while your laptop is off, and every
reply lands in one inbox where AI sorts out who wants to order, who has a question and who wants to stop.

- **Your own numbers.** Link several WhatsApp numbers by QR code. Campaigns spread messages across them
  with random delays, daily caps per number, rest breaks and quiet hours.
- **Personal messages.** `{{name}}` and other columns from your sheet, word choices (`{Hi|Hello}`),
  several versions per campaign, and one attachment.
- **One inbox.** Replies from every number and campaign in one place. Answer from the number that sent
  the campaign, and let AI rephrase your reply in a tone or draft one you check before sending.
- **Know where each customer is.** Mark people Interested, Ordered or Paid, tag them (VIP, Giza branch), and send
  the next campaign to just that group.
- **AI that suggests, never sends.** Sorts replies in Egyptian Arabic, Franco and English, and reads your
  message before a campaign starts. Use Claude, OpenAI, your ChatGPT plan or OpenCode.
- **Respectful by default.** STOP replies are honoured right away, numbers not on WhatsApp are skipped,
  and opt-outs reach every campaign.

> The screenshots use made-up demo data for a bakery in Cairo, with no real people or numbers. The reply labels
> were made by Claude (`claude-opus-5-5`) through Sadaa itself.

## How it works

### 1. Link your numbers

Add each WhatsApp number by scanning a QR code, the same way you link WhatsApp Web. The Numbers page shows
what each one sent today and how people answer it.

<img src="docs/screenshots/numbers.png" alt="Numbers page with two linked numbers, their messages today, reply rate and opt-out rate">

### 2. Import your contacts

Drop a CSV or Excel file, or paste numbers. Sadaa finds the country of each number, merges duplicates and
keeps extra columns, like a branch or a first name, to use in messages.

Two more ways to collect people, both on the Contacts page:

- **Join QR code.** Print it at your counter or post it. A scan opens WhatsApp with اشترك already typed;
  when the customer sends it, Sadaa saves their number and name as someone who asked to hear from you,
  and replies right away from that number with a welcome message you can edit or turn off (once a day
  per person at most). WhatsApp always needs the customer to press send; no QR can send for them.
  Needs the reply webhook (automatic when `PUBLIC_URL` is set).
- **Contacts saved on your phones.** Copies the numbers saved in a linked phone's address book. Blocked
  contacts, unsaved chats and WhatsApp's hidden `@lid` ids are skipped. These people did not sign up, so
  message only those who know you.

<img src="docs/screenshots/contacts.png" alt="Contacts page listing imported customers with their source and WhatsApp status">

### 3. Write the message and start

Write one or more versions of the message and see them as your customers will. Before you start, Sadaa
checks the message and, with AI on, reads it the way a customer would. The campaign page shows progress
and when it will finish at the pace you chose.

<img src="docs/screenshots/campaign.png" alt="Campaign page: 751 of 1,000 sent, the message editor in Arabic, and a WhatsApp-style preview of two versions">

### Arabic interface

Press **العربية** at the bottom of the menu, or on the login page, to switch the whole app to Arabic,
right to left. The choice is kept in the browser. English stays the default.

### 4. Answer replies

Every reply comes to the Inbox, already sorted: Interested, Question, Wants to stop, Wrong number. Reply
right there, or stop messaging a number with one click.

- **Rephrase in a tone.** Type your reply, pick a tone (Friendly, Professional, Shorter, Persuasive, Apologetic)
  and press Rephrase. AI rewrites it in the same language and dialect, keeping prices, dates and `{{name}}`.
  Undo brings your own words back. Only the text you typed goes to the AI.
- **Draft with AI.** Write your business info once in Settings → AI. "Draft with AI" writes a reply from that
  and the conversation only, in the customer's language, and never invents prices or hours. You read it, change
  it and press Send. Only the business info and the messages go to the AI.
- **Stage and tags.** Beside each conversation, and on the Contacts page: a stage (Interested, Ordered, Paid,
  Not interested) and free tags. A clear "I want it" reply sorted by AI marks the person Interested if they have
  no stage yet. On a campaign's Recipients tab, "Or from your contacts" adds everyone with a stage and tag, for
  example everyone Interested who hasn't ordered.
- **Follow-up.** On the Sending tab, turn on one more message N days after the first, from the same number. It
  skips anyone who replied, opted out or is marked Ordered, Paid or Not interested, and can be limited to people
  who read the first message (needs the `message.ack` webhook). It runs while the campaign sends and after it
  completes, with the same pacing, limits and quiet hours; pausing or cancelling stops it.

<img src="docs/screenshots/inbox.png" alt="Inbox: list of replies with labels, a conversation in Arabic, and the customer's details">

### 5. Choose your AI

In Settings → AI, pick a provider, paste its key and choose a model from the list it offers. Or press
Continue with ChatGPT to use your ChatGPT plan instead of a key.
Only message text goes to the AI, never phone numbers or names.

<img src="docs/screenshots/ai-settings.png" alt="AI settings: the provider in use, four provider choices, and what the AI can see">

<table>
  <tr>
    <td width="62%"><img src="docs/screenshots/today-dark.png" alt="Today page in dark mode"></td>
    <td><img src="docs/screenshots/mobile-inbox.png" alt="Inbox conversation on a phone"></td>
  </tr>
  <tr><td>Dark mode follows your system</td><td>Works on a phone</td></tr>
</table>

<img src="docs/screenshots/login.png" alt="Login page with a password field and a sample conversation">

## Quick start (local, with the mock gateway)

Needs Node 22.13+ (Node 24 recommended; uses the built-in `node:sqlite`).

```sh
npm install
cp .env.example .env          # set ADMIN_PASSWORD, OPENWA_URL=http://localhost:2785, OPENWA_API_KEY=test-key
npm run mock                  # terminal 1: fake OpenWA on :2785 with sessions s1 and s2
npm start                                           # terminal 2 (loads .env)
```

Open http://localhost:3000 and log in with `ADMIN_PASSWORD`. AI is optional: set it up later in Settings → AI.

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

AI sorts replies and reviews messages before sending. Without it everything else works, and exact STOP
replies are still honoured.

The easy way: open **Settings → AI** in the app, pick a provider, paste its key, then **Test connection**.
Keys saved there are stored in the app's database on your server and win over environment variables.
You can also set them in `.env`:

| Provider | `AI_PROVIDER` | Needs | Default model |
|---|---|---|---|
| Claude (default) | `claude` | `ANTHROPIC_API_KEY` | `claude-opus-5-5` |
| OpenAI | `openai` | `OPENAI_API_KEY` | `gpt-6.2-sol` |
| OpenCode | `opencode` | `OPENCODE_API_KEY` from opencode.ai (paid models only: free ones refuse other apps) | `kimi-k3` |
| ChatGPT plan | `chatgpt` | Your ChatGPT Plus or Pro plan, no API key (below) | `gpt-6.2-sol` |

`AI_MODEL` picks another model. Only message text is sent, never phone numbers or names.

**ChatGPT plan (Sign in with ChatGPT).** In Settings → AI, pick ChatGPT plan and press **Continue with ChatGPT**.
Sign in in the new tab, choose your workspace and press Allow.

- **Sadaa on the same computer as your browser:** it connects by itself.
- **Sadaa on a server:** OpenAI only sends you back to `http://127.0.0.1:1455` on your own computer, so that tab
  ends on a page that cannot load. Copy its address and paste it into Sadaa. The address works once, only for
  this sign-in. (This paste step is a standard OAuth fallback; OpenAI's guide for servers describes signing in
  locally and moving the credentials, which still works: run `npm run chatgpt-login` on your computer and
  upload `~/.config/sadaa/chatgpt-auth.json` under "Other way".)

Sadaa renews the sign-in by itself. The model list shows the models your plan offers.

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
with events `message.received`, `message.ack` and `message.failed` (the last two give the Delivered and Read counts):

```
https://<host>/webhook/openwa/<WEBHOOK_TOKEN>
```

Set `PUBLIC_URL` too (e.g. `https://sadaa.example.com`, or `http://wa-campaigns:3000` on the Docker network) and Sadaa registers it by itself for every number you add from the Numbers page. For numbers added before that, or in OpenWA directly, use the OpenWA dashboard or the API. Numbers added before delivery ticks existed only have `message.received`; add the two ack events to their webhook in the OpenWA dashboard:

```sh
curl -X POST "$OPENWA_URL/api/sessions/<sessionId>/webhooks" \
  -H "X-API-Key: $OPENWA_API_KEY" -H 'Content-Type: application/json' \
  -d '{"url":"https://<host>/webhook/openwa/<WEBHOOK_TOKEN>","events":["message.received","message.ack","message.failed"]}'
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
- Daily cap per number (default 150), shared across campaigns.
- **Warm-up.** A number's first send starts a 14-day ramp: 20 a day on days 1-3, then 30, 50, 80 and 120, then the
  campaign's own limit. The Numbers page shows the day. "Skip warm-up" is there for numbers that already send a lot.
- **Auto-pause.** Every 30 s Sadaa looks at a running campaign's last 100 sends (once at least 50 are in) and pauses it
  if more than 2% of the people messaged opted out, more than 20% are not on WhatsApp, or more than 10% failed to
  deliver. A restriction on any of its numbers pauses it too. The campaign page says why; Resume starts a fresh window.
  Thresholds: `AUTOPAUSE_MIN_SENDS`, `AUTOPAUSE_OPTOUT_PCT`, `AUTOPAUSE_INVALID_PCT`, `AUTOPAUSE_ACKFAIL_PCT`.
  These are Sadaa's own heuristics, not numbers from WhatsApp.
- **Frequency cap.** People another campaign messaged in the last 7 days who haven't replied are skipped, at Start
  and again at send time. Change it per campaign under Sending → "Skip people messaged in the last" (0 turns it off).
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
- Delivered and Read counts follow whatsapp-web.js ack names and were written without a captured OpenWA
  `message.ack`. They only show once an ack arrives; check one real delivery before trusting them.
- Multiple admins are not included.

## License

[AGPL-3.0](LICENSE). You can use, change and self-host Sadaa freely. If you run a changed version for
other people over a network, share your changes under the same license.
