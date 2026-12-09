# WA Campaigns: plan for enhancing the app before deploy

I spot-checked five of the audit's claims in the source and they hold:
- `STOP_RE` matches a reply only if the whole message is the STOP word (`src/server.js:22`, used at `:181`).
- Replies from `@lid` senders are dropped (`server.js:188`).
- A 10 MB JSON parser runs on every route (`server.js:165`).
- On boot, any row stuck in `sending` is set back to `pending` (`src/worker.js:75`).
- The daily cap is checked against the campaign's setting (`worker.js:130`).

Two more things I could see: there is no `Idempotency-Key` in `src/openwa.js`, and there is no `init`/`stop_grace_period` in the compose files.

Everything about real OpenWA or WhatsApp behaviour comes from the briefs (OpenWA v0.36.0 docs, WhatsApp FAQ pages, partner copies of Meta pages). Anything that depends on unconfirmed OpenWA payloads is marked **[UNVERIFIED-OPENWA]**.

---

## 1. Ban risk: the honest version

**What no setting can fix**
- OpenWA drives WhatsApp Web as an unofficial client. Bulk or automated marketing through it is against WhatsApp's Terms. WhatsApp says the apps are "not intended for bulk or automated messaging" and bans are partly decided by machine-learning classifiers (faq.whatsapp.com/5957850900902049).
- The main ban triggers are blocks and reports, plus messaging people who never contacted you. Pacing does not change those. WhatsApp: "If many people block or report your messages, your account can be restricted" (faq.whatsapp.com/717472490411581). A restricted account loses its linked devices, which is exactly what OpenWA runs as.
- OpenWA's own README says the "first-ever message to a large batch of numbers that have never messaged you" is "the single most reliable way to get restricted" (README lines 110-112). It also says the risk is never zero and to use a dedicated number you can afford to lose (lines 95-104).
- A cold or bought list will get the number banned whatever the settings are.

**What genuinely lowers risk** (ordered by effect):
1. Message only people who opted in, and record where that consent came from.
2. Honour every opt-out, in any wording, including from `@lid` senders.
3. Send relevant, clearly identified messages with a STOP line.
4. Never send duplicates.
5. Pause automatically on negative signals: opt-outs, complaints, invalid numbers, restrictions.
6. Ramp up new numbers slowly and cap how often each person is messaged.
7. Use a dedicated number on the whatsapp-web.js engine. OpenWA rates that engine lower risk than Baileys.

Also: WhatsApp has been testing a monthly cap on messages that get no reply (TechCrunch, 2025-10-17). Low reply rates may soon hit a hard limit as well as raising risk.

**The no-ban path: the official WhatsApp Business Cloud API**
- It needs recorded opt-in and pre-approved templates.
- New senders start at 250 unique users per 24h. Business verification raises that to 2K, then automatically to 10K, 100K and unlimited, as long as quality stays Medium or High. Source: Meta snippets and partner docs, not fetched from Meta directly.
- Egypt marketing price: $0.0644 per delivered message plus 14% VAT, about **$0.073**. Utility and service messages are about $0.0041. Source: third-party copies of Meta's rate card; check Meta's own rate card before budgeting.

| Volume | Approx. cost |
|---|---|
| 1,000 messages | ~$73 |
| 10,000 messages | ~$734 |
| 50,000 messages/month | ~$3,670 |

- Code effort is about 2-4 days (Phase 2). Meta onboarding (business verification, display name, template approval) takes days to weeks.
- Run Cloud API on a **separate number** from OpenWA. Whether an OpenWA session survives on a Coexistence number is unverified; don't try it.

---

## 2. Must-fix before deploy

**Blocks deploy** (F1-F4 cause duplicates, lost opt-outs or easy DoS; F5-F6 are cheap hardening done in the same pass):

> Status 2026-12-09: F1-F6 built and checked against the mock gateway (`scripts/mock-openwa.js` now replays `Idempotency-Key` and can delay replies). The OpenWA-side behaviour marked **[UNVERIFIED-OPENWA]** (idempotent replay, `@lid` lookup, `senderPhone`, `ENGINE_PAGE_RELOADING`) still needs one check against the real gateway before go-live.

| # | What | Why | Size | Files | Verify |
|---|---|---|---|---|---|
| F1 | Stop re-sending after a timeout or 5xx. Send `Idempotency-Key: wac-<campaignId>-<recipientId>` on every send (the audio caption needs its own key). Treat `409 IDEMPOTENCY_OUTCOME_UNKNOWN`, timeouts and send-time 5xx as "failed – outcome unknown", not retry. Don't count `ENGINE_PAGE_RELOADING` toward benching. | `openwa.js:13-24` wraps every fetch failure as status 0. `worker.js:278-284` then sets the row back to `pending`, so a slow send (e.g. video) is sent again. Duplicates lead to reports. | S | `src/openwa.js`, `src/worker.js` | Mock: delay a reply past the timeout and assert exactly one send. Real **[UNVERIFIED-OPENWA]**: an idempotent replay returns `Idempotent-Replayed: true` |
| F2 | Shut down cleanly on redeploy | Node runs as PID 1 with no SIGTERM handler, so Docker SIGKILLs it mid-send. On boot, `sending` rows go back to `pending` (`worker.js:75`) and get re-sent. | S | `docker-compose.dokploy.yml` (`init: true`, `stop_grace_period: 200s`), `src/server.js` (SIGTERM handler: stop worker, wait for busy sends with a time limit, close db and server), `src/worker.js:75` (mark leftover `sending` rows `failed` as "interrupted – check manually") | Mock: `docker stop` during a slow send, then check no row is re-sent |
| F3 | Stop losing opt-outs | `@lid` senders are dropped (`server.js:188`). Read `data.senderPhone` first, fall back to `GET …/contacts/{id}/phone`, and if both fail show "needs manual opt-out" in the UI. Widen `STOP_RE` to catch "stop please" and common Arabic phrases (the AI classifier in Phase 1 covers the rest). | S | `src/server.js` | Mock: send `@lid` + `senderPhone` payloads. **[UNVERIFIED-OPENWA]**: capture one real `message.received` before go-live |
| F4 | Cut the body-size limit | Anyone can send unauthenticated 10 MB JSON bodies (`server.js:165`). Use 100 KB globally and the 10 MB parser only on the authenticated `/api/optouts` route. | XS | `src/server.js` | curl a 1 MB POST to `/api/login` and expect 413 |
| F5 | Block CSRF | Start, cancel, retry and un-bench take no body and the cookie is SameSite=Lax, so a sibling subdomain can trigger them. Reject non-GET `/api` requests when `Sec-Fetch-Site` is not same-origin or `Origin` doesn't match `Host`. Add `frame-ancestors 'none'`. | XS | `src/server.js` | Unit test: cross-origin POST gets 403 |
| F6 | Make Test send respect safety rails | It ignores opt-outs, busy/next-send timing and the daily counter (`server.js:500-521`). | XS | `src/server.js` | Mock |

**Before the first real campaign**:

| # | What | Size | Files |
|---|---|---|---|
| F7 | Enforce the daily cap per number, not per campaign (`worker.js:130` checks `c.daily_cap`, so two campaigns on one number add up). This is also where the warm-up ramp goes (P4). | S | `src/db.js` (`session_limits`), `src/worker.js`, `public/index.html` |
| F8 | Make stalls and restrictions visible. Log a reason when a campaign has no eligible sender. Log and pause when a restriction first appears. `/healthz` should run `SELECT 1` and check the last tick was under 60s ago. | S | `src/worker.js`, `src/server.js` |
| F9 | Lock down media serving. Add `nosniff` and `CSP: sandbox` on uploads, serve non-image/video/audio files as attachments, cap attachment uploads at 16 MB, clear the media cache on pause/cancel, and bundle Alpine locally instead of loading it from a CDN with no integrity check. | S | `src/server.js`, `src/worker.js`, `src/config.js`, `public/` |
| F10 | Daily consistent backup: `VACUUM INTO /app/data/backups/…`, keep 7. Volume on local disk only (WAL mode needs shared memory). | XS | `src/db.js` or `src/server.js` |
| F11 | Make logins revocable. Tie the cookie to a hash of the admin password so a password change logs everyone out, cut it to 7 days, add a global login-failure limiter, and warn when `ADMIN_PASSWORD` is under 16 characters. | S | `src/server.js`, `src/config.js` |
| F12 | Deploy config: exactly 1 replica, no zero-downtime mode. Pin the OpenWA image to `v0.36.0` (it releases every few days). Set `SEND_PACING_ENABLED=true` on OpenWA. | config | Dokploy |

**Tests to add with these fixes** (there are 6 tests today, all for `utils.js`): worker tests against `scripts/mock-openwa.js` with a temporary `DB_PATH`, covering timeout with no re-send, restart recovery, cap enforced across two campaigns, and the webhook with `c.us` / `@lid` / group / `fromMe` / wrong-token payloads.

---

## 3. Phase 1: build now

| # | What | Why | Size | Files | Verify |
|---|---|---|---|---|---|
| P1 | **Turn on OpenWA's built-in pacing.** Its warm-up schedule is `20,40,80,…` per day and its first-contact cap is `5,10,20,…`. Tell its 429s apart: a pacing 429 has `code: SEND_PACING_LIMITED`; the general rate limiter's 429 has no code and should be a short wait, not the 600s default at `worker.js:261`. Show the reason. | The ramp and cold-contact limits already exist in OpenWA and survive restarts | XS | Dokploy env, `src/worker.js` | Mock 429s with and without `code`. Real: check the first day's allowance stops at 20 |
| P2 | **Upgrade the webhook.** Verify the HMAC `X-OpenWA-Signature` against the raw body (keep the path token as a second check). De-duplicate on `idempotencyKey`. Register the webhook from the app with `POST /api/sessions/{id}/webhooks` + `/test`. Subscribe to `message.received`, `message.ack`, `message.failed`, `session.restriction`, `session.disconnected` and `session.status`. | It feeds everything below, and removes the manual curl setup step | M | `src/server.js`, `src/openwa.js`, `src/db.js` | Mock emitter in `scripts/mock-openwa.js`. **[UNVERIFIED-OPENWA]**: signature header name and the shape of a real delivery |
| P3 | **React to restrictions immediately.** On `session.restriction`, bench the sender until `expiresAt`, pause its campaigns, and show `kind` and `expiresAt`. On `reachout_timelock`, stop sending to new contacts. | A restriction is the last warning before a ban. Today it is only caught by the 15s poll, and `kind` and `expiresAt` are ignored. | S | `src/server.js`, `src/worker.js`, `public/index.html` | Mock event. Real: can't be triggered safely; rely on the mock |
| P4 | **Warm-up ramp per sender.** Record a `first_seen` date; the effective cap is the minimum of the ramp (e.g. day 1-3: 20, then rising over about 14 days) and the configured cap. Show "Day 4 of 14 · 30/day". | New numbers sending at full volume get restricted | S (after F7) | `src/db.js`, `src/worker.js`, `public/index.html` | Mock: fake the date and assert the cap |
| P5 | **Consent gate.** Add a required `consent_source` field (e.g. "customers who bought in 2026", "website opt-in form") plus a confirmation checkbox. `start` refuses without them, and the CSV export includes them. | It is WhatsApp policy (opt-in) and the biggest lever on reports | S | `src/db.js`, `src/server.js`, `public/index.html` | Unit test |
| P6 | **Require an opt-out line.** Start refuses a message with no STOP / إلغاء line. The existing "+ STOP footer" button fixes it in one click. | WhatsApp policy, and fewer blocks: people opt out instead of reporting | XS | `src/server.js` | Unit test |
| P7 | **Cross-campaign frequency cap.** At start, skip phones messaged in the last N days (default 7) who never replied, and show "214 excluded: 180 recent, 34 opted out". | One person getting 3 campaigns a week leads to blocks | S | `src/server.js`, `src/worker.js` | Unit test on the `recipients` query |
| P8 | **Reply tracking and basic inbox.** New `inbound` table holding every non-group, non-`fromMe` message, linked to the latest `sent` recipient for that phone. Add a `replied_at` column. Replies screen with a list and filters; no sending from it yet. | Replies are the strongest health signal, and today they are thrown away | M | `src/db.js`, `src/server.js`, `public/index.html` | Mock webhook. **[UNVERIFIED-OPENWA]** for the `@lid` mapping |
| P9 | **Delivery and read tracking.** Store `message.ack` and `message.failed` status against `recipients.message_id`. Show delivered and read rates per campaign and per sender. | Lets you see when delivery collapses | S | `src/server.js`, `src/db.js` | **[UNVERIFIED-OPENWA]**: does the send's `messageId` match the ack's `messageId` (the docs show a `true_<chat>_<id>` form)? Capture one real ack first, and hide the metric until it's confirmed |
| P10 | **Deterministic auto-pause.** In the worker, pause the campaign and write the reason when any of these trip: opt-outs + complaints over 2% of the last 100 sends; invalid numbers over 20% after 50 attempts (also use the normal `min_delay` after an invalid result, audit M8); failed acks over 10%; a restriction appears; the same sender benched twice in 24h halves its cap. Persist bench state in the DB. | It acts on the real ban drivers. These thresholds are our own heuristics, not Meta numbers; make them editable in Settings. | M | `src/worker.js`, `src/db.js` | Mock scenarios for each rule |
| P11 | **AI reply classifier** (details in §6). The exact-match STOP check stays as the fast path. AI labels the rest: opt_out / complaint / wrong_number / interested / question / neutral / auto_reply / other. The first three are added to opt-outs automatically (undoable) and count toward P10. | Catches "مش عايز رسايل" and "msh 3ayez", which today keep getting messaged | M | new `src/ai.js`, `src/server.js`, `src/db.js`, `package.json` (`@anthropic-ai/sdk`) | Measure accuracy on a labelled set of about 100 Egyptian Arabic, Franco-Arab and English replies. Smoke-test the real API call shape once. |
| P12 | **AI pre-send reviewer.** Code checks first: opt-out line, business name, unmatched `{{vars}}`, link shorteners, length. Then the AI rates spam risk and clarity and lists issues with a suggested rewrite. It never edits the message itself. Start warns if the current message (by hash) hasn't been reviewed; the owner can override. | Clearer, identified messages get fewer reports | S | `src/ai.js`, `src/server.js`, `public/index.html` | Fixture messages; one real API smoke test |
| P13 | **Setup checklist on Home.** Steps: OpenWA reachable (`/api/health/ready`), a sender ready, webhook test event received, OpenWA pacing on, consent recorded, first campaign. Plus a banner: dedicated number, whatsapp-web.js engine, link to the Cloud API option. | The owner is not a specialist; a missing webhook means opt-outs are lost | S | `src/server.js` (`/api/me`), `public/index.html` | Mock plus the real first deploy |
| P14 | **Check numbers before the campaign starts** (asked for 2026-12-09). A "Check numbers" step on the Audience tab runs OpenWA `contacts/check` over every pending recipient before Start, paced like sending (one check every few seconds, spread across the chosen numbers, inside a daily check limit) so a big list isn't looked up in one burst. Numbers not on WhatsApp are marked and skipped; the result shows "1,142 on WhatsApp, 46 not". Results older than 7 days are checked again at send time. | Cleaner list before sending, a true count up front, fewer failed sends | S | `src/worker.js`, `src/server.js`, `public/index.html` | Mock: list with not-on-WhatsApp numbers, assert they end `invalid` before Start and the pace holds |
| P15 | **Sadaa's own contact book** (asked for 2026-12-09). Keep each person's name and columns from the file in Sadaa, so the Inbox, the Numbers page and exports show "Mona Adel, Giza" instead of a bare number, across campaigns. Plus a **join link and QR code** for the shop (wa.me link with a ready "اشترك" message): customers who scan it message you first, which records consent and starts a real chat. | You know who replied; customers who message first are the strongest protection against reports | M | `src/db.js`, `src/server.js`, `public/index.html` | Unit test on contact upsert; mock inbound "اشترك" adds consent |

> Status 2026-12-09: P8 inbox built (SPEC §7.7) with sending replies from it, which the row above deferred: list, thread, reply from the campaign's number, Mark done, Stop messaging. Checked on the mock gateway only; the `@lid` mapping and media field names still need a captured real `message.received`. `replied_at` isn't a column: replies are looked up from `replies` by phone.

> Status 2026-12-09: P11 and P12 built (`src/ai.js`, Opus 5.5 with `fallbacks: "default"`), checked end-to-end against a mock of the Messages API: request shape, no phone numbers or names sent, refusal and API errors go to a person, AI-off mode. **Not yet done:** a real API smoke test (no key on this machine) and the ~100-reply labelled accuracy set. P11 doesn't feed P10 yet (P10 isn't built). Unmapped `@lid` free-text replies are not classified.

**Before P8, P9 and P11 go live**: spend one day on a dedicated test number with the pinned OpenWA, linked to two of your own phones. Capture one `message.received` from each phone, one `message.ack`, and the signature header. Commit them as fixtures.

---

## 4. Phase 2: next

| # | What | Size | Notes |
|---|---|---|---|
| Q1 | New screen structure (§5): Home, Campaigns, Inbox, Audiences, Templates, Senders, Settings | L | `public/index.html` |
| Q2 | Contacts and lists with consent source and date per contact. Opt-outs move under Audiences › Suppressed, showing the source (keyword / AI / manual). | M | Replaces per-campaign re-imports |
| Q3 | Campaign Report funnel: Sent → Delivered → Read → Replied, then opted out / not on WhatsApp / failed | M | Delivered and Read only after P9 is confirmed |
| Q4 | A/B variants: `campaigns.variants`, `recipients.variant = id % n`, results per variant. A variant is cut automatically if its opt-out rate is more than twice the others after at least 100 sends each. | M | `worker.js:216` |
| Q5 | Supervised reply assistant: drafts answers from a business FAQ; a person approves each send. Auto-send is off by default and never applies to opt-out, complaint or wrong-number replies. | L | Needs Q1's Inbox and a send path |
| Q6 | Health explainer: the P10 rules decide, AI only explains, with "Apply" buttons that are never applied automatically | S | |
| Q7 | Templates library (name, language, last used, reply rate) | S | Prepares for Cloud API templates |
| Q8 | Cloud API sender: `src/cloudapi.js` posting templates to `graph.facebook.com`, a webhook with `hub.challenge` + `X-Hub-Signature-256`, treat error 131049 as "skip for 24h", a template picker with variable mapping | L (2-4 days) | Separate number. Test with a mock, then Meta's test number. |
| Q9 | Arabic right-to-left interface | M | See §5 |
| Q10 | Low-severity audit items: store each campaign's column list instead of recomputing it every poll (L1), trim events by age (L2), rotate campaign order so later ones don't starve (L6), multer `fieldSize` (L8), generic message on 500s (L9) | S | |

---

## 5. Design direction

Keep the current system: teal `#0E7A5F`, Inter + IBM Plex Sans Arabic, and the existing `.tile`, `.chip c-ok/warn/bad` and `.bubble` styles. Change the structure, not the visual identity.

- **Home** (new): the setup checklist, which collapses when done. Below it, one row per sender with reply, opt-out, fail and not-on-WhatsApp rates, a Healthy / Needs attention chip and a one-line recommendation. Pattern: Klaviyo deliverability (mobbin.com/screens/3d1f5b33-…).
- **Campaign tabs**: Message | Audience | Sending | **Review** | **Report** | Activity.
  - Audience shows the exclusion counts from P7.
  - Review is a pass/fail card list plus the AI card with chips ("Add opt-out line", "Write Arabic version"). Each chip shows a diff before it is applied. Start stays disabled until the hard checks pass.
- **Inbox**: three panes. Filters (Unread / Interested / Questions / Opt-out / Complaints) | conversations | WhatsApp-style thread plus contact details (consent source, last campaign). Actions: Mark opted out, Pause sender. Pattern: Front and Intercom inboxes.
- **Senders** (renamed from Sessions): warm-up stage, effective cap, 7-day rates, restriction kind and expiry, webhook status.
- **Arabic right-to-left**: language toggle sets `<html lang="ar" dir="rtl">`, one strings dictionary, logical CSS properties throughout, mirrored chevrons, phone numbers kept `dir="ltr"`.
- **Accessibility**: proper labels on chips and tiles (`aria-label`), visible focus, contrast check on the teal. A full Dynamic Type check isn't applicable (web), but test browser zoom at 200%.
- **Wording**: present spintax as "personalization / variety", never as a way to avoid detection.

The design brief has the Mobbin references: HoneyBook / Klaviyo checklist, Mailchimp funnel, Linktree audience columns, Customer.io suggestion chips.

---

## 6. AI features

**Plumbing**
- One `src/ai.js` that knows nothing about OpenWA, so it carries over to the Cloud API unchanged.
- `ANTHROPIC_API_KEY` in Dokploy; no key means AI is off, with a warning.
- Structured JSON output. Always check `stop_reason`: a refusal or `max_tokens` result goes to "needs human".
- Send message text only, never phone numbers. Store each AI result in SQLite and in `events` for audit. Egypt's data protection law (Law 151/2020) applies; have someone check it.

| Feature | Model / effort | Cost (brief estimates, not measured) |
|---|---|---|
| Reply classifier (P11) | Start on `claude-opus-5-5` at effort low. Switch to `claude-haiku-5-5` only if it matches Opus on the labelled Arabic set. | Opus ~$8-14 per 1,000 replies; Sonnet ~$4-7; Haiku ~$0.15-0.25 |
| Pre-send reviewer (P12) | `claude-opus-5-5` at effort high (runs rarely) | ~$0.07 per review |
| Health explainer (Q6) | Opus at effort medium | ~$0.05 per explanation |
| Drafting / A/B (Q4) | Opus at effort high | ~$0.10 per drafting session |
| Reply assistant (Q5) | Opus at effort medium, or Sonnet | ~$30-45 per 1,000 questions on Opus; ~$15-25 on Sonnet |

Re-check model ids and prices against the Anthropic docs when building. The briefs' figures are based on assumed token counts.

**Human-in-the-loop rule**: AI proposes; code applies; a person approves anything material.
- AI may only **add** opt-outs, which can be undone. It never removes them, never edits a message by itself, never changes settings, and never sends without approval.
- If the API is down, nothing is blocked: the exact STOP check and the P10 rules keep working, and AI results wait in "Needs review".

---

## 7. Won't do

- **Device or browser fingerprint spoofing, or fake typing/presence before bulk sends**: they exist to hide automation.
- **Zero-width or invisible characters, homoglyphs, or AI rewriting so every message is unique**: they exist to defeat duplicate and spam detection.
- **Burner numbers, buying numbers, or swapping in new numbers after a ban**: that is ban evasion.
- **A proxy per number to avoid linking**: it hides that one operator runs many accounts. OpenWA's README suggests this; we won't.
- **Scraped, bought or group-harvested lists**: there is no consent, and it is an explicit ban trigger.
- **AI "warm-up" chats between your own numbers**: fake engagement meant to mislead trust scoring.
- **Misusing WhatsApp's message-limit exception for cold blasting**.
- **Saving recipients as phone contacts so WhatsApp doesn't see a bulk send** (asked 2026-12-09): it exists to make a bulk send look personal. It also doesn't address what actually triggers bans, which is recipients blocking and reporting, and whether *they* know you. P15's contact book and join link cover the legitimate part.

---

Not checked: nothing here has run against a real OpenWA or the Anthropic API. The `@lid` mapping, the ack message-id format and the webhook signature header all need one real capture. Meta prices and tiers come from partner copies, not Meta.

Risk: if you deploy before F1-F3, real customers can get duplicate messages on the first slow send or redeploy, and some opt-outs will be lost. Even with everything above, marketing through OpenWA still breaks WhatsApp's Terms.

Key files: `/Users/mac/marketing/wa-campaigns/src/server.js`, `/Users/mac/marketing/wa-campaigns/src/worker.js`, `/Users/mac/marketing/wa-campaigns/src/openwa.js`, `/Users/mac/marketing/wa-campaigns/src/db.js`, `/Users/mac/marketing/wa-campaigns/public/index.html`, `/Users/mac/marketing/wa-campaigns/docker-compose.dokploy.yml`, `/Users/mac/marketing/wa-campaigns/scripts/mock-openwa.js`.

---

# Reviewer corrections

- **§1, risk reducer 7. This is evasion presented as hygiene.** OpenWA's README ranks the engines by how easy they are for WhatsApp to fingerprint, so picking one for that reason is the same category as the fingerprint spoofing in §7.
  - Plan text: "7. Use a dedicated number on the whatsapp-web.js engine. OpenWA rates that engine lower risk than Baileys."
  - Replace with: "7. Use a dedicated number, not your main business line, so a restriction can't take that line down. Use the default engine (whatsapp-web.js) and don't choose or tune engines to be harder to detect. If this number is restricted or banned, stop and move to the Cloud API. Don't replace the number (see §7)."
  - Apply the same change to P13's banner text, "dedicated number, whatsapp-web.js engine".

- **§5 Wording. Spintax is the same mechanism as an item in §7.** `README.md:98` says "Use spintax so messages differ" and `SPEC.md:151` says "spintax encouraged". That is per-recipient randomisation to make messages non-identical, which §7 rejects when AI does it. Renaming it doesn't change what it does.
  - Plan text: "**Wording**: present spintax as "personalization / variety", never as a way to avoid detection."
  - Replace with: "**Spintax**: delete `README.md:98` and the 'spintax encouraged' line at `SPEC.md:151`. Don't list spintax as a ban-risk measure. Steer people to Q4's measured A/B variants. If spintax is kept, it's an optional wording tool, off by default in new campaigns."

- **P1 verify step and P4. The real ceiling is wrong.** In a marketing list almost every recipient is a "cold" first contact. OpenWA's cold cap (`5,10,20,40,60,80,100`) is tighter than its warm-up allowance (`20,40,…`), so day 1 stops at **5**, not 20. P4's "day 1-3: 20" can never be reached.
  - Plan text: "Real: check the first day's allowance stops at 20"
  - Replace with: "Real **[UNVERIFIED-OPENWA]**: on a cold list, day 1 should stop at 5 with `SEND_PACING_LIMITED`. Tell the owner that about 315 first-contact messages per number in week 1 is the real limit."
  - Plan text: "P4 | **Warm-up ramp per sender.** … (e.g. day 1-3: 20, then rising over about 14 days)"
  - Replace with: "P4 | **Show OpenWA's pacing stage per sender** (display only, from the 429 reason). Add an app-side ramp only if P1 turns out not to work on the pinned image." Size drops to XS.

- **F1 is missing the idempotency outcomes, and its scope is too wide.**
  - Plan text: "Treat `409 IDEMPOTENCY_OUTCOME_UNKNOWN`, timeouts and send-time 5xx as "failed – outcome unknown", not retry."
  - Replace with: "Treat `409 IDEMPOTENCY_OUTCOME_UNKNOWN` and timeouts or 5xx **from the `send-*` call only** as 'failed – outcome unknown'. `checkNumber` timeouts happen before anything is sent and can still retry. Map `422 IDEMPOTENCY_KEY_REUSED` to failed with a clear reason, and treat `409 IDEMPOTENCY_KEY_IN_PROGRESS` as wait-and-retry. Note: 'Retry failed' (`server.js:361`) reuses the same key within 24h, so OpenWA replays the first response. That is right for an unknown outcome, but it may never resend if OpenWA caches error responses **[UNVERIFIED-OPENWA]**."
  - Also mark `ENGINE_PAGE_RELOADING` as **[UNVERIFIED-OPENWA]**. It comes from the docs only.
  - Code check: the generic branch at `worker.js:278-284` covers status 0, 409 and 5xx for both checkNumber and send. That is why the split above is needed.

- **F-table header overstates two rows.** F5 (CSRF, which needs an XSS on a sibling subdomain) and F6 (test send) don't cause duplicates, lost opt-outs or DoS.
  - Plan text: "**Blocks deploy** (these cause duplicate messages to customers, lost opt-outs, or easy DoS):"
  - Replace with: "**Blocks deploy** (F1-F4 cause duplicates, lost opt-outs or easy DoS; F5-F6 are cheap hardening done in the same pass):"

- **P3 relies on unverified OpenWA behaviour and on state OpenWA doesn't keep.**
  - Plan text: "Mock event. Real: can't be triggered safely; rely on the mock"
  - Replace with: "**[UNVERIFIED-OPENWA]**: the event shape comes from docs only. OpenWA keeps `restriction` in memory only, so persist bench-until-`expiresAt` in the app DB. On `reachout_timelock`, pause every campaign on that sender, because almost every campaign recipient is a new contact."

- **P7 has a dependency it doesn't mention.**
  - Plan text: "skip phones messaged in the last N days (default 7) who never replied"
  - Replace with: "skip phones messaged in the last N days (default 7). Add the 'unless they replied' exception after P8 adds `replied_at`."

- **P10 needs unbuilt or unverified inputs.**
  - Plan text: "failed acks over 10%"
  - Replace with: "failed acks over 10% (**[UNVERIFIED-OPENWA]**; off until P9's message-id match is confirmed)"
  - Also note that the 'complaints' term needs P11. Until then the rule counts opt-outs only.

- **P12 framing.** A "spam risk" score with rewrite suggestions slides into tuning text to get past filters.
  - Plan text: "Then the AI rates spam risk and clarity"
  - Replace with: "Then the AI rates how a recipient would see the message: clarity, whether the sender is identified, relevance to the recorded consent source, and whether there is an opt-out. It never rates or rewrites for getting past filters."

- **§6 cost math. The Haiku figure is low.** At Haiku 5.5's $0.10/$0.50 per MTok with the brief's token assumptions (1.5k system, 400 in, 300 out), a warm cache gives about $0.20 per 1,000 replies. A cold or uncached prompt gives about $0.34-0.38, and a 1.5k prompt may be under Haiku's minimum cacheable size. The Opus figure ($4/$20 → $7.9 warm, about $15 cold), the Sonnet figure, $0.07 per review and $0.10 per draft all check out.
  - Plan text: "Haiku ~$0.15-0.25"
  - Replace with: "Haiku ~$0.20-0.40. All figures assume about 300 output tokens. Opus 5.5 can't turn thinking off, so real output may be higher."

- **§1 Cloud API tiers.** The brief says limits are per business portfolio.
  - Plan text: "New senders start at 250 unique users per 24h."
  - Replace with: "A new business portfolio starts at 250 unique users per 24h. Limits are per portfolio since 2025-10-07, not per number."
  - The Egypt cost table is correct: $0.0644 × 1.14 = $0.0734, giving $73 / $734 / $3,671.

Everything else I checked against the code holds:
- The line references at `server.js:22`, `:165`, `:181`, `:188` and `worker.js:75`, `:130`, `:261`.
- `node` runs as PID 1 (`Dockerfile` CMD).
- There is no `Idempotency-Key`, `init` or `stop_grace_period`.
- There are 6 tests.
- `FOOTER_AR` contains "STOP", so P6's footer check works.

I didn't re-check the OpenWA docs or Meta prices against their sources; I only checked them against the briefs. Main risk: P1, P3, P9 and P10 all depend on OpenWA payloads nobody has captured, so do the one-day capture before relying on any of them.
