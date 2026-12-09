# WA Campaigns — Build Plan

A self-hosted web app that runs WhatsApp marketing campaigns through an existing **OpenWA** gateway
(`rmyndharis/OpenWA`, NestJS, port 2785). It runs on the server 24/7, so campaigns keep sending
while the user's laptop is off.

---

## 1. Goals

- Import numbers from CSV / Excel (.xlsx) or a pasted list; extra columns become personalization variables.
- Compose a message with **variables** (`{{name}}`), **spintax** (`{Hi|Hello|Hey}`) and an optional **attachment** (image, video, audio, document).
- Choose **one or more OpenWA sessions**; the app rotates sends across them.
- A background worker sends **server-side**, with human-like pacing, daily caps, rest breaks, quiet hours, retries and a session "circuit breaker".
- Live progress, per-recipient status, CSV export, and an opt-out list (manual and automatic via "STOP" replies).

Non-goals (v1): multi-user/tenant, a contact CRM, two-way inbox, analytics beyond delivery status.

---

## 2. Stack

| Layer | Choice | Why |
|---|---|---|
| Runtime | **Node.js 24** (ES modules) | Same ecosystem as OpenWA; has built-in `node:sqlite`, so no native builds |
| Web/API | **Express 4** | Minimal; one process serves the API, the UI and the worker |
| DB | **SQLite** (`node:sqlite`, WAL mode) on a Docker volume | No DB server to run |
| Uploads | `multer` (memory storage, size limit) | |
| Import | `csv-parse` + `read-excel-file` | Avoids the vulnerable npm `xlsx` package |
| Auth | `cookie-parser` signed cookie + single `ADMIN_PASSWORD` | One owner |
| UI | One `public/index.html` with **Alpine.js** (CDN) and plain CSS | No build step |
| Deploy | Dockerfile + docker-compose, optional Traefik labels | Runs next to OpenWA on the same Docker network |

The worker runs **in-process** (`setInterval` ticker). Run only **one replica**, because pacing state is in memory.

---

## 3. OpenWA API used (verified against the repo's `openapi.json`)

Base: `${OPENWA_URL}/api`, header `X-API-Key: <key>`. Chat id for a person: `<intl digits>@c.us`.

| Purpose | Call |
|---|---|
| List sessions | `GET /sessions` → `[{ id, name, status, phone, pushName, restriction, lastError, ... }]`; `status` ∈ created, initializing, qr_ready, authenticating, **ready**, disconnected, action_required, failed |
| Add a number | `POST /sessions` `{ name }` (3–50 letters, digits, hyphens) → `201 { id, name, status:'created' }`, then `POST /sessions/{id}/start` |
| QR | `GET /sessions/{id}/qr` → `{ qrCode: 'data:image/png;base64,…', status }`, `400` until `qr_ready` |
| Phone code instead of QR | `POST /sessions/{id}/pairing-code` `{ phoneNumber: digits }` → `201 { pairingCode, status }`, `409` unless `qr_ready` |
| Is number on WhatsApp | `GET /sessions/{id}/contacts/check/{number}` → `{ number, exists, whatsappId }` |
| Send text | `POST /sessions/{id}/messages/send-text` `{ chatId, text }` → `201 { messageId, timestamp }` |
| Send media | `POST /sessions/{id}/messages/send-image` / `send-video` / `send-audio` / `send-document` with `{ chatId, base64, mimetype, filename?, caption? }` |
| Webhook (for STOP) | Register in OpenWA dashboard or `POST /sessions/{id}/webhooks` `{ url, events:["message.received"], secret }` |

Error body: `{ statusCode, message, code?, retryAfterSeconds? }`. Notable: **429 / `code: SEND_PACING_LIMITED`** with `retryAfterSeconds`.

Don't use OpenWA's `send-bulk`.

---

## 4. Project structure

```
wa-campaigns/
├─ src/config.js, db.js, utils.js, openwa.js, worker.js, server.js, ai.js
├─ public/index.html
├─ scripts/mock-openwa.js
├─ Dockerfile, docker-compose.yml, .env.example, README.md
```

## 5. Configuration (`.env`)

| Var | Default | Notes |
|---|---|---|
| `ADMIN_PASSWORD` | — | Required; refuse all logins if empty |
| `SESSION_SECRET` | random | Cookie signing |
| `OPENWA_URL` | `http://openwa:2785` | |
| `OPENWA_API_KEY` | — | From OpenWA `data/.api-key` |
| `TZ` | `Africa/Cairo` | Daily caps and quiet hours |
| `DEFAULT_COUNTRY` | `EG` | Country for numbers with no country code when the file has no hint. Otherwise each number's country is detected from the number, and local numbers get the file's most common country |
| `WEBHOOK_TOKEN` | — | Enables `POST /webhook/openwa/:token` |
| `MAX_ATTEMPTS` | 3 | Per recipient, transient errors |
| `CHECKS_PER_DAY` | 400 | WhatsApp lookups per number per day for the pre-start check |
| `AI_PROVIDER` | `claude` | Which AI does reply sorting and message review: `claude`, `openai`, `chatgpt` or `opencode`. Only that provider's key is used. Without it AI is off; everything else works. Settings → AI in the app saves provider, model and keys in the `settings` table; those win over env |
| `ANTHROPIC_API_KEY` | — | Key for `claude` (`claude-opus-5-5`) |
| `OPENAI_API_KEY` | — | Key for `openai` (Responses API, `gpt-6.2-sol`) |
| `OPENCODE_API_KEY` | — | Key for `opencode` (OpenCode Console, Chat Completions at `opencode.ai/inference/openai/v1`, `kimi-k3`). Free OpenCode models refuse other apps (403) |
| `AI_MODEL` | per provider | Overrides the model above |
| `AI_BASE_URL` | — | Overrides the OpenAI-style base URL (`openai`, `chatgpt`, `opencode`), e.g. a test server |
| (file) `DATA_DIR/chatgpt-auth.json` | — | For `chatgpt`: Sign in with ChatGPT credentials made by `npm run chatgpt-login` on a computer with a browser, or, simpler, by Continue with ChatGPT in Settings → AI (the server listens on 127.0.0.1:1455 for 15 min; on a remote server the owner pastes the callback address), uploaded there, or copied here. The server refreshes them (rotating refresh token, written atomically, `0600`) |
| `SEND_TIMEOUT_MS` | 60000 | How long a text send waits for OpenWA (media: 3×). Keep `stop_grace_period` above 3× this |
| `SESSION_FAILURE_TRIP` | 5 | Consecutive failures before benching a session |
| `SESSION_TRIP_MINUTES` | 30 | Bench duration |
| `MAX_UPLOAD_MB` | 64 | |

## 6. Data model (SQLite) — already created in src/db.js

campaigns, recipients (UNIQUE(campaign_id, phone)), optouts (global), session_daily (per session per local day, shared across campaigns), events (keep last ~5000).

## 7. Core logic

### 7.1 Phone normalization — done in utils.normalizePhone.

### 7.2 Import
- `.xlsx` → `read-excel-file`; CSV/TXT → `csv-parse` with delimiter auto-detected (`,` `;` tab), BOM stripped.
- Header detection: if any first-row cell isn't a phone number, treat that row as headers (lowercased).
- Phone column = first header in `phone, number, mobile, whatsapp, tel, رقم, الرقم, موبايل, هاتف`, else column 0.
- Every other column → `vars`. Numbers already in `optouts` are inserted as `opted_out`.
- Return `{ added, duplicates, invalid, optedOut, columns }`. Pasted text: one per line, `number,name` allowed.

### 7.3 Message rendering — done in utils.renderMessage (fillVars then spin then trim).

### 7.4 Worker loop (ticks every 1 s, one tick at a time)
In-memory per session: `{ nextAt, fails, trippedUntil, busy }`. Session list cached for 15 s from `GET /sessions`.

For each `running` campaign:
1. Skip if `scheduled_at` is in the future, `paused_until` is in the future, or local time is inside quiet hours (windows can cross midnight).
2. Eligible sessions = selected AND status `ready` AND no `restriction` AND not busy AND `nextAt ≤ now` AND not tripped AND `todayCount < daily_cap`.
3. Rotate the start index per campaign (round-robin).
4. For each eligible session: take the oldest `pending` recipient → mark `sending` + `session_id` → mark session busy → `processOne()` async (don't await in the loop).
5. If no pending and no sending remain → `completed`, set `finished_at`, free the media cache.

`processOne(campaign, recipient, session)`:
1. If phone in `optouts` → `opted_out`, done (no send slot used).
2. If `check_numbers`: call check; `!exists` → `invalid` and a short 2–5 s gap on the session. Use returned `whatsappId` as `chatId` if it ends with `@c.us`.
3. Render text; send media (base64, cached in memory per file) or text.
4. On success: in one transaction, set `sent` + `message_id` + `sent_at` and bump `session_daily`; reset `fails`; increment the campaign batch counter; every `batch_size` sends, set `paused_until = now + batch_pause` minutes.
5. Always: clear busy; set `nextAt = now + random(min_delay, max_delay)` unless the error handler already pushed it further.

Error handling:
| Error | Action |
|---|---|
| 429 or `SEND_PACING_LIMITED` | Session `nextAt = now + retryAfterSeconds (default 600)`; recipient → `pending`; attempts not counted |
| 400 / 413 / 422 | Recipient → `failed` permanently with the message |
| 401 / 403 / 404 | Retry the recipient later; **bench the session** immediately; force a session refresh |
| Timeout, 5xx or `409 IDEMPOTENCY_OUTCOME_UNKNOWN` **from a send** | recipient → `failed` "Outcome unknown"; never retried automatically, because the message may have been delivered. Every send carries `Idempotency-Key: wac-<campaignId>-<recipientId>`, so Retry failed replays instead of sending twice |
| `409 IDEMPOTENCY_KEY_IN_PROGRESS` | recipient → `pending`, session waits 60 s |
| 0 (network/timeout), 409, 5xx before the send (lookup) or connection refused | attempts++ (→ `failed` at `MAX_ATTEMPTS`, else `pending`); session `fails++` (not for `ENGINE_PAGE_RELOADING`), `nextAt = now + 30 s`; bench at `SESSION_FAILURE_TRIP` |
| App killed mid-send | on next start, rows left in `sending` → `failed` "Interrupted"; SIGTERM waits up to 3 × `SEND_TIMEOUT_MS` for sends in flight |

On startup: reset any `sending` → `pending`.

### 7.5 Opt-outs
- Manual add/remove in the UI; adding also flips matching `pending` recipients to `opted_out`.
- `POST /webhook/openwa/:token` (public, timing-safe token compare): reply 200 right away; for `message.received`, not `fromMe`, not a group, where body matches `^(stop|unsubscribe|cancel|الغاء|إلغاء|ايقاف|توقف)$` (case-insensitive) → insert into optouts. Parse defensively (`data|payload|message` → `body|text`, `from|chatId`).

### 7.6 AI (src/ai.js)
One provider, picked in Settings → AI or by `AI_PROVIDER` (claude, openai, chatgpt, opencode). Settings → AI also shows which key is set (last 4 characters only, never the key), and Test connection sorts one sample reply and stores the result. Only message text goes to it, never phone numbers or names. Structured JSON output (JSON schema, strict where the API has it); stopping early, a refusal, bad JSON or an API error → the item waits for a person. Claude: server-side fallback (`fallbacks: "default"`) re-runs a declined request on Anthropic's recommended model. ChatGPT: Responses API with `store: false`, `stream: true`, no `max_output_tokens`, done only on `response.completed`; a plan usage limit (`subscription_sharing_usage_*`) waits for a person; the token refreshes 5 min before expiry, one refresh at a time. OpenCode: `response_format` is not documented by OpenCode [UNVERIFIED].
- **Reply sorting (P11).** Webhook text that isn't an exact STOP/join word, from a phone a campaign reached (`recipients.status = 'sent'`), goes into `replies` and is classified at effort low: opt_out / complaint / wrong_number / interested / question / neutral / auto_reply / other. The first three at high confidence are opted out with reason `AI: …` (undo via `POST /api/replies/:id {action:'undo'}`); at low confidence they wait as `review`. Actions: `optout`, `undo`, `dismiss`, `retry`. AI only ever adds opt-outs.
- **Message review (P12).** `POST /api/campaigns/:id/review`: rule checks (`messageChecks`: unmatched braces, `{{var}}` not in the list without a fallback, link shorteners, no opt-out line, over 1,000 chars), then an effort-high review per version: clear, says who is writing, has an opt-out, fits the consent source, issues, suggested text. It never rates for getting past filters and never edits the message; "Use this text" copies a suggestion into the editor for the owner to save. Stored in `campaigns.review` with `review_hash` (sha256 of the versions); Start asks for confirmation when the hash doesn't match.

### 7.7 Inbox (P8)
Every non-group, non-`fromMe` message from a phone a campaign reached (`recipients.status = 'sent'`) is kept in `replies` (`direction = 'in'`), whether or not AI is on; other chats on the same number stay out of Sadaa. Exact STOP words are kept too, already `handled`. Media without text is stored as a placeholder (`hasMedia`/`type` field names are [UNVERIFIED-OPENWA]). `replies.status = 'none'` marks rows outside AI sorting (AI off, STOP words, outgoing), so the Opt-outs AI card lists only `pending`/`done`/`review`. The worker stores the text each person got in `recipients.text`; older sends show the campaign message as written. A conversation **needs a reply** while it has an unhandled incoming message and the phone isn't opted out.
- `GET /api/inbox/count` → `{needs}` (sidebar badge, every poll) · `GET /api/inbox` → newest 500 conversations; the page filters (Needs reply, Interested, Questions, Opted out, All) and searches them itself · `GET /api/inbox/:phone` → thread (campaign sends + replies in time order), consent, columns, opt-out.
- `POST /api/inbox/:phone/send {text}`: a person's reply, sent with `reserveSession` from the number that sent them the campaign, not counted toward the daily campaign limit. Refused for opted-out numbers. Marks the conversation handled.
- `POST /api/inbox/:phone {action}`: `done` · `optout` (reason "Stopped from the inbox").
- Not built: AI suggested replies (Q5, needs the shop's price list/FAQ), read receipts (P9), notes, manual labels.

## 8. REST API — see the SHARED CONTRACT in your prompt (it is authoritative).

## 9. UI (single page, Alpine.js, polls every 5 s)

1. Login
2. Today (home, `#/today`, `GET /api/today`): counts since local midnight in `TZ` (sent with change vs this time yesterday, people who replied and how many need a reply, opt-outs as a share of sent, numbers found not on WhatsApp); messages per hour today across all numbers, current hour highlighted; up to 5 conversations that need a reply; one card per running campaign (status incl. resting and quiet hours, progress, waiting, failed, rough finish time, numbers, pace, replies so far). Not built: setup checklist, reply-webhook status, daily limit left, quiet-hour shading on the chart.
2b. Campaigns list (`#/campaigns`): name, status chip, progress bar, sent/total, failed/invalid, "+ New campaign".
3. Campaign page: Message (name, textarea `dir="auto"`, variable/spintax help, detected `{{columns}}`, attachment upload/remove, live preview of 3 variations as WhatsApp-style bubbles); Recipients (file import or paste, previewed first with `?preview=1`, which saves nothing: people to add from N rows, countries found with shares, numbers with no country code and the country assumed for them with a "Treat them as" picker that re-runs the preview, duplicates, opted out earlier, known not on WhatsApp, not valid with row number, cell and reason (first 500, downloadable as CSV), first 3 rows as read with the phone column letter and the {{fields}} the other columns give; then "Add N people" imports with the same input; "Clear unsent"); Sending (session checkboxes with status + sent today, min/max delay, daily cap, rest every N for M minutes, quiet hours, scheduled start, number check toggle, throughput estimate "≈ X/hour, Y/day by caps, done in Z"); send timeline above it, "When this campaign will send": a day-by-day plan in `TZ` from now (or the scheduled start, or the end of a rest), each day sending at the paced rate until the daily limit (today: what the picked ready numbers have left), quiet hours or midnight, with a 24-hour strip per day, the finish day and time and what slows it; the progress line, Estimate box and Today card use the same finish time. Client-side only; assumes the picked numbers stay ready and get their full limit on later days; Test send; Progress (bar + counters, "resting until…", export CSV); recipient table with status filter tabs and paging; activity log; actions Start, Pause, Retry failed, Duplicate, Cancel, Delete. Settings locked while running. Don't overwrite form edits on auto-refresh unless the status changed.
4. Numbers (OpenWA sessions, route `#/numbers`, `#/sessions` still works): stats (ready of total, sent today, replies and opt-outs in the last 24 h as a share of people messaged); one card per number with status (Ready, Warming up for the first 7 days after its first campaign send, Resting until… with the reason, Waiting for scan, Restricted, Disconnected), sent today and 7-day reply and opt-out rates of the people it messaged; "Use it again now" un-benches; "Show QR code" (`GET /api/sessions/:sid/qr`, refreshed every poll while shown; response shape [UNVERIFIED-OPENWA]). "Start" for numbers that are created, disconnected or failed (`POST /api/sessions/:sid/start`). "Add numbers" dialog: a list of names to link (OpenWA session names, 3–50 letters, digits or hyphens, no rename), each in turn is created and started (`POST /api/sessions` → OpenWA `POST /sessions` + `/start`), then linked by QR (polled every 3 s, refreshed while showing) or by an 8-character phone code (`POST /api/sessions/:sid/pairing-code` → OpenWA `/pairing-code`, only while `qr_ready`); becomes Linked when the status turns `ready` and moves to the next; Skip leaves it waiting on this page. Endpoints from the OpenWA docs, not yet tried on a real gateway. Not built: pause, remove, OpenWA's own warm-up limits, per-number webhook status.
5. Opt-outs: list, add, remove.
6. Inbox: conversation list with filters and search · WhatsApp-style thread with AI labels under replies · reply box (from the campaign's number) · details: consent, campaign, columns, Stop messaging. Three columns ≥1200px, details under the thread below that, list and thread as separate screens on mobile.

## 10. Deployment

- `Dockerfile`: `node:24-alpine`, `tzdata`, `npm install --omit=dev`, non-root `node` user, volume `/app/data`, healthcheck `/healthz`, `CMD node --no-warnings src/server.js`.
- `docker-compose.yml`: external network shared with OpenWA (`docker network create openwa`), `env_file: .env`, named volume, `restart: unless-stopped`, Traefik labels commented in. Dashboard behind HTTPS.
- README: setup, registering the OpenWA webhook to `https://<host>/webhook/openwa/<WEBHOOK_TOKEN>` with event `message.received`, backups.

## 11. Safety defaults (main risk is numbers getting banned)

- Hard floor of 5 s between sends per session; defaults 25–60 s random.
- Daily cap per number (default 150) shared across campaigns; lower for new numbers (20–30/day week 1).
- Rest breaks (40 msgs → 10 min), spintax encouraged, number check on by default.
- Default footer suggestion "Reply STOP to unsubscribe" + automatic opt-out.
- Respect OpenWA's `SEND_PACING_LIMITED`; consider `SEND_PACING_ENABLED=true` in OpenWA too.
- Skip sessions with a `restriction`; bench sessions that keep failing.
- Quiet hours optional; 3 a.m. messages get reported more.

## 12. Later (v2)
Delivery/read receipts via `message.ack`; saved contact lists; per-session warm-up schedules; multiple admins; reply inbox; A/B variants.
