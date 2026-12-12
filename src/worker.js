import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { db, tx, logEvent, saveCheck, freshSince } from './db.js';
import { openwa, OpenWAError } from './openwa.js';
import { renderMessage, localNow, inQuietHours, mediaTypeFromMime, randInt, warmupDay, warmupCap, msgKey, guardReason } from './utils.js';

const SESSION_CACHE_MS = 15000;

const runtime = new Map(); // sessionId -> { nextAt, fails, benchedUntil, busy }
const rrIndex = new Map(); // campaignId -> round-robin start index
const batchCount = new Map(); // campaignId -> sends since last rest
const mediaCache = new Map(); // media_path -> base64

let sessionCache = null;
let sessionCacheAt = 0;
let sessionFetch = null;
let timer = null;
let ticking = false;
let lastTickError = '';

function rt(id) {
  if (!runtime.has(id)) runtime.set(id, { nextAt: null, fails: 0, benchedUntil: null, busy: false });
  return runtime.get(id);
}

export async function getSessions(force = false) {
  if (!force && sessionCache && Date.now() - sessionCacheAt < SESSION_CACHE_MS) return sessionCache;
  sessionFetch ??= openwa.listSessions()
    .then((list) => {
      sessionCache = Array.isArray(list) ? list : list?.data ?? [];
      sessionCacheAt = Date.now();
      return sessionCache;
    })
    .finally(() => { sessionFetch = null; });
  try {
    return await sessionFetch;
  } catch (e) {
    if (!sessionCache) throw e;
    return sessionCache;
  }
}

export function getRuntime() {
  for (const s of sessionCache || []) rt(s.id);
  return Object.fromEntries([...runtime].map(([id, r]) => [id, { ...r }]));
}

export function resetSession(id) {
  Object.assign(rt(id), { nextAt: null, fails: 0, benchedUntil: null });
}

/** Warm-up state of a number: { day, cap, off }. day 0 = warmed up. */
export function warmup(sid) {
  const row = db.prepare('SELECT first_day, warmup_off FROM senders WHERE session_id = ?').get(sid);
  const day = warmupDay(row?.first_day ?? null, localNow().day);
  return { day, cap: warmupCap(day), off: !!row?.warmup_off };
}

/** Today's limit for a number in a campaign: the campaign's limit, lower while the number warms up. */
export function dailyLimit(sid, campaignCap) {
  const w = warmup(sid);
  return w.off ? campaignCap : Math.min(campaignCap, w.cap);
}

/**
 * The last time another campaign messaged this phone in the past `days` days and got no reply since, or null.
 * @returns {{ sent_at: string, name: string }|null}
 */
// a follow-up counts as the latest message from that campaign
// prepared once: Start runs this for every pending recipient, and preparing per call was ~4x slower
const recentStmt = db.prepare(`SELECT MAX(x.sent_at, COALESCE(x.followup_at, '')) AS sent_at, c.name FROM recipients x JOIN campaigns c ON c.id = x.campaign_id
    WHERE x.phone = ? AND x.status = 'sent' AND x.campaign_id != ? AND MAX(x.sent_at, COALESCE(x.followup_at, '')) >= ?
    AND NOT EXISTS (SELECT 1 FROM replies p WHERE p.phone = x.phone AND p.direction = 'in' AND p.created_at >= x.sent_at)
    ORDER BY 1 DESC LIMIT 1`);
export function recentlyMessaged(phone, campaignId, days) {
  if (!(days > 0)) return null;
  return recentStmt.get(phone, campaignId, new Date(Date.now() - days * 86400000).toISOString()) ?? null;
}

export const recentNote = (hit) => `Messaged by "${hit.name}" on ${hit.sent_at.slice(0, 10)} with no reply yet`;

export function todayCount(sessionId) {
  return db.prepare('SELECT count FROM session_daily WHERE session_id = ? AND day = ?').get(sessionId, localNow().day)?.count ?? 0;
}

/** The campaign's attachments: the main one first, then the extras. */
export function mediaList(c) {
  if (!c?.media_path) return [];
  return [{ path: c.media_path, mime: c.media_mime, name: c.media_name, type: c.media_type }, ...parseIds(c.alt_media)];
}

/** The message versions: the main one first, then the extras. */
export const messageList = (c) => [c.message, ...parseIds(c.alt_messages)];

/**
 * Which message version and attachment recipient n gets. Even split, same answer on every retry;
 * the attachment index steps once per full round of versions so the two don't always pair up.
 */
export function pickVariant(c, n) {
  const msgs = messageList(c);
  const media = mediaList(c);
  return { message: msgs[n % msgs.length], mediaIndex: media.length ? Math.floor(n / msgs.length) % media.length : -1 };
}

export async function loadMedia(campaign, index = 0) {
  const m = mediaList(campaign)[index];
  if (!m) return null;
  if (!mediaCache.has(m.path)) mediaCache.set(m.path, (await fs.readFile(m.path)).toString('base64'));
  return {
    base64: mediaCache.get(m.path),
    mimetype: m.mime || 'application/octet-stream',
    filename: m.name || path.basename(m.path),
    type: m.type || mediaTypeFromMime(m.mime || ''),
  };
}

export function clearMediaCache(p) {
  if (p) mediaCache.delete(p);
  else mediaCache.clear();
}

export const INTERRUPTED = 'Interrupted while sending: it may have been delivered. Check the chat before using Retry failed';

export function startWorker() {
  // rows left in 'sending' mean the app died mid-send; resending could duplicate, so a person decides
  const { changes } = db.prepare("UPDATE recipients SET status = 'failed', error = ?, attempts = attempts + 1 WHERE status = 'sending'").run(INTERRUPTED);
  if (changes) logEvent(null, 'warn', `${changes} sends were interrupted by a restart and marked failed`);
  if (timer) return;
  // pacing lives in memory; restore it from each session's last send so a restart can't break the delay floor
  for (const s of db.prepare(`SELECT r.session_id AS id, MAX(r.sent_at) AS last, c.min_delay FROM recipients r
    JOIN campaigns c ON c.id = r.campaign_id WHERE r.sent_at IS NOT NULL GROUP BY r.session_id`).all()) {
    rt(s.id).nextAt = Date.parse(s.last) + Math.max(5, s.min_delay) * 1000;
  }
  timer = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try {
      await tick();
      lastTickError = '';
    } catch (e) {
      // OpenWA down repeats every tick; only warn when the reason changes
      if (e.message !== lastTickError) console.warn(`worker: ${e.message}`);
      lastTickError = e.message;
    } finally {
      ticking = false;
    }
  }, config.workerTickMs);
}

export function stopWorker() {
  clearInterval(timer);
  timer = null;
}

/**
 * Take a sender for a one-off send (test message) under the same rules as the campaign loop:
 * ready, not restricted or benched, not mid-send, its wait has passed, under the daily limit.
 * Returns { sid } or { error } saying why none is free. Call releaseSession(sid, gapMs) after.
 */
export async function reserveSession(ids, dailyCap) {
  const byId = new Map((await getSessions()).map((s) => [s.id, s]));
  const now = Date.now();
  let soonest = null;
  for (const id of ids) {
    const s = byId.get(id);
    const r = rt(id);
    if (!s || s.status !== 'ready' || s.restriction || (r.benchedUntil && r.benchedUntil > now) || todayCount(id) >= dailyLimit(id, dailyCap)) continue;
    if (r.busy || (r.nextAt ?? 0) > now) { soonest = Math.min(soonest ?? Infinity, r.busy ? now + 5000 : r.nextAt); continue; }
    r.busy = true;
    return { sid: id };
  }
  return { error: soonest ? `Your numbers are pacing between messages. Try again at ${new Date(soonest).toLocaleTimeString('en-GB', { timeZone: config.tz })}`
    : 'None of the selected numbers can send right now: not connected, restricted, resting or at today\'s limit' };
}

export function releaseSession(sid, gapMs) {
  const r = rt(sid);
  r.busy = false;
  r.nextAt = Math.max(r.nextAt ?? 0, Date.now() + gapMs);
}

/** Resolves once no send or check is in flight, or after maxMs. Returns true if idle. */
export async function waitIdle(maxMs) {
  const end = Date.now() + maxMs;
  while ([...runtime.values()].some((r) => r.busy)) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
  return true;
}

const inFuture = (iso, now) => !!iso && Date.parse(iso) > now;

function parseIds(json) {
  try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}

async function tick() {
  const sessions = await getSessions();
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const now = Date.now();
  for (const r of runtime.values()) if (r.benchedUntil && r.benchedUntil <= now) r.benchedUntil = null;

  const campaigns = db.prepare("SELECT * FROM campaigns WHERE status = 'running' ORDER BY id").all();
  for (const c of campaigns) {
    const { pending, sending } = db.prepare(`SELECT
      COALESCE(SUM(status = 'pending'), 0) AS pending, COALESCE(SUM(status = 'sending'), 0) AS sending
      FROM recipients WHERE campaign_id = ?`).get(c.id);
    if (!pending && !sending) {
      complete(c);
      continue;
    }
    if (!pending || inFuture(c.scheduled_at, now) || inFuture(c.paused_until, now) || inQuietHours(c.quiet_start, c.quiet_end)) continue;

    const eligible = parseIds(c.session_ids).filter((id) => {
      const s = byId.get(id);
      const r = rt(id);
      return s && s.status === 'ready' && !s.restriction && !r.busy
        && (r.nextAt ?? 0) <= now && !r.benchedUntil && todayCount(id) < dailyLimit(id, c.daily_cap);
    });
    if (guard(c, byId, now)) continue;
    if (!eligible.length) continue;

    const start = (rrIndex.get(c.id) ?? 0) % eligible.length;
    rrIndex.set(c.id, start + 1);
    for (let i = 0; i < eligible.length; i++) {
      const sid = eligible[(start + i) % eligible.length];
      const rec = claim(c.id, sid);
      if (!rec) break;
      rt(sid).busy = true;
      processOne(c, rec, sid);
    }
  }
  checkTick(byId, now);
  followTick(byId, now);
}

/**
 * Follow-ups: one more message, N days after the first, from the same number, to people who haven't replied.
 * Runs for running and completed campaigns; pausing or cancelling stops it. Same pacing, limits and quiet hours.
 */
function followTick(byId, now) {
  const campaigns = db.prepare("SELECT * FROM campaigns WHERE followup_on = 1 AND followup_text != '' AND status IN ('running', 'completed') ORDER BY id").all();
  for (const c of campaigns) {
    if (inFuture(c.paused_until, now) || inQuietHours(c.quiet_start, c.quiet_end)) continue;
    const due = new Date(now - c.followup_days * 86400000).toISOString();
    const free = new Set(parseIds(c.session_ids).filter((sid) => {
      const s = byId.get(sid);
      const r = rt(sid);
      return s && s.status === 'ready' && !s.restriction && !r.busy && (r.nextAt ?? 0) <= now && !r.benchedUntil && todayCount(sid) < dailyLimit(sid, c.daily_cap);
    }));
    if (!free.size) continue;
    const recs = db.prepare(`SELECT * FROM recipients WHERE campaign_id = ? AND status = 'sent' AND followup_status IS NULL AND sent_at <= ?
      ${c.followup_if_read ? 'AND read_at IS NOT NULL' : ''} ORDER BY sent_at LIMIT 200`).all(c.id, due);
    for (const rec of recs) {
      const why = followupSkip(rec);
      if (why) {
        db.prepare("UPDATE recipients SET followup_status = 'skipped', followup_error = ? WHERE id = ?").run(why, rec.id);
        continue;
      }
      if (!free.has(rec.session_id)) continue; // the number that sent the first message is busy; try next tick
      free.delete(rec.session_id);
      rt(rec.session_id).busy = true;
      sendFollowup(c, rec, rec.session_id);
      if (!free.size) break;
    }
  }
}

/** Why a follow-up should not go to this person, or ''. */
export function followupSkip(rec) {
  if (db.prepare('SELECT 1 FROM optouts WHERE phone = ?').get(rec.phone)) return 'Opted out';
  if (db.prepare("SELECT 1 FROM replies WHERE phone = ? AND direction = 'in' AND created_at >= ?").get(rec.phone, rec.sent_at)) return 'Replied';
  const stage = db.prepare('SELECT stage FROM contacts WHERE phone = ?').get(rec.phone)?.stage;
  if (stage === 'ordered' || stage === 'paid' || stage === 'lost') return `Marked ${stage}`;
  return '';
}

async function sendFollowup(c, rec, sid) {
  const r = rt(sid);
  let gap = randInt(Math.max(5, c.min_delay), Math.max(5, c.min_delay, c.max_delay)) * 1000;
  try {
    let vars = {};
    try { vars = JSON.parse(rec.vars || '{}'); } catch {}
    const text = renderMessage(c.followup_text, vars);
    const known = db.prepare('SELECT wa_id FROM contacts WHERE phone = ?').get(rec.phone);
    const chatId = known?.wa_id?.endsWith('@c.us') ? known.wa_id : `${rec.phone}@c.us`;
    await openwa.sendText(sid, chatId, text, `wac-${c.id}-${rec.id}-f1`);
    tx(() => {
      db.prepare("UPDATE recipients SET followup_status = 'sent', followup_at = ?, followup_text = ?, followup_error = NULL WHERE id = ?")
        .run(new Date().toISOString(), text, rec.id);
      countSend(sid);
    });
    r.fails = 0;
  } catch (e) {
    const status = e instanceof OpenWAError ? e.status : 0;
    if (status === 429 || e?.code === 'SEND_PACING_LIMITED' || e?.code === 'IDEMPOTENCY_KEY_IN_PROGRESS' || e?.notSent) {
      // nothing went out; leave it waiting and try again later
      gap = Math.max(gap, (Number(e.retryAfterSeconds) > 0 ? Number(e.retryAfterSeconds) : 600) * 1000);
    } else {
      // may or may not have been delivered: never retried automatically, so nobody gets it twice
      db.prepare("UPDATE recipients SET followup_status = 'failed', followup_error = ? WHERE id = ?").run(String(e.message).slice(0, 300), rec.id);
      if (++r.fails >= config.sessionFailureTrip) bench(sid, c.id, `${r.fails} sends failed in a row`);
      gap = Math.max(gap, 30000);
    }
    logEvent(c.id, 'warn', `Follow-up to ${rec.phone} via ${sid}: ${e.message}`);
  } finally {
    r.busy = false;
    r.nextAt = Math.max(r.nextAt ?? 0, Date.now() + gap);
  }
}

/** Pre-start WhatsApp checks: same numbers, same pacing slots as sending, never during a send. */
function checkTick(byId, now) {
  const since = freshSince();
  for (const c of db.prepare("SELECT * FROM campaigns WHERE checking = 1 AND status IN ('draft', 'paused') ORDER BY id").all()) {
    // numbers already known not to be on WhatsApp need no new lookup
    db.prepare(`UPDATE recipients SET status = 'invalid', error = 'Not on WhatsApp' WHERE campaign_id = ? AND status = 'pending'
      AND phone IN (SELECT phone FROM contacts WHERE on_whatsapp = 0 AND checked_at >= ?)`).run(c.id, since);
    const unchecked = (limit) => db.prepare(`SELECT r.* FROM recipients r LEFT JOIN contacts k ON k.phone = r.phone
      WHERE r.campaign_id = ? AND r.status = 'pending' AND (k.checked_at IS NULL OR k.checked_at < ?) ORDER BY r.id LIMIT ?`)
      .all(c.id, since, limit).filter((r) => !checking.has(r.phone));
    if (!unchecked(checking.size + 1).length) {
      if ([...checking.values()].includes(c.id)) continue; // last lookups still in flight
      db.prepare('UPDATE campaigns SET checking = 0 WHERE id = ?').run(c.id);
      const { yes, no } = db.prepare(`SELECT COALESCE(SUM(status = 'pending'), 0) AS yes, COALESCE(SUM(status = 'invalid'), 0) AS no
        FROM recipients WHERE campaign_id = ?`).get(c.id);
      logEvent(c.id, 'info', `Number check done: ${yes} on WhatsApp, ${no} not`);
      continue;
    }
    const free = parseIds(c.session_ids).filter((sid) => {
      const s = byId.get(sid);
      const r = rt(sid);
      return s && s.status === 'ready' && !s.restriction && !r.busy && (r.nextAt ?? 0) <= now && !r.benchedUntil
        && checksToday(sid) < config.checksPerDay;
    });
    const recs = unchecked(checking.size + free.length);
    free.forEach((sid, i) => {
      const rec = recs[i];
      if (!rec) return;
      checking.set(rec.phone, c.id);
      rt(sid).busy = true;
      checkOne(c, rec, sid);
    });
  }
}

const checking = new Map(); // phone -> campaignId, lookups in flight so two numbers never check the same person

// checks share session_daily with sends under their own key, so they never use up the send limit
const checkKey = (sid) => `check:${sid}`;
export const checksToday = (sid) => todayCount(checkKey(sid));

async function checkOne(c, rec, sid) {
  const r = rt(sid);
  let gap = randInt(3, 8) * 1000;
  try {
    const res = await openwa.checkNumber(sid, rec.phone);
    tx(() => {
      saveCheck(rec.phone, !!res?.exists, typeof res?.whatsappId === 'string' ? res.whatsappId : null);
      if (!res?.exists) db.prepare("UPDATE recipients SET status = 'invalid', error = 'Not on WhatsApp' WHERE id = ? AND status = 'pending'").run(rec.id);
      countSend(checkKey(sid));
    });
    r.fails = 0;
  } catch (e) {
    const status = e instanceof OpenWAError ? e.status : 0;
    if (status === 429) gap = (Number(e.retryAfterSeconds) > 0 ? Number(e.retryAfterSeconds) : 600) * 1000;
    else if ([401, 403, 404].includes(status)) bench(sid, c.id, e.message);
    else { gap = 30000; if (++r.fails >= config.sessionFailureTrip) bench(sid, c.id, `${r.fails} failed checks in a row`); }
    logEvent(c.id, 'warn', `Check ${rec.phone} via ${sid}: ${e.message}`);
  } finally {
    checking.delete(rec.phone);
    r.busy = false;
    r.nextAt = Math.max(r.nextAt ?? 0, Date.now() + gap);
  }
}

function claim(campaignId, sid) {
  const rec = db.prepare("SELECT * FROM recipients WHERE campaign_id = ? AND status = 'pending' ORDER BY id LIMIT 1").get(campaignId);
  if (!rec) return null;
  const { changes } = db.prepare("UPDATE recipients SET status = 'sending', session_id = ? WHERE id = ? AND status = 'pending'").run(sid, rec.id);
  return changes ? rec : null;
}

function complete(c) {
  const { changes } = db.prepare("UPDATE campaigns SET status = 'completed', finished_at = ?, paused_until = NULL WHERE id = ? AND status = 'running'")
    .run(new Date().toISOString(), c.id);
  if (!changes) return;
  rrIndex.delete(c.id);
  batchCount.delete(c.id);
  for (const m of mediaList(c)) clearMediaCache(m.path);
  logEvent(c.id, 'info', 'Campaign completed');
}

function setRecipient(id, status, error, countAttempt = false) {
  db.prepare(`UPDATE recipients SET status = ?, error = ?, attempts = attempts + ?, done_at = CASE WHEN ? IN ('invalid', 'failed') THEN ? END WHERE id = ?`)
    .run(status, error ?? null, countAttempt ? 1 : 0, status, new Date().toISOString(), id);
}

const GUARD_EVERY_MS = 30000;
const lastGuard = new Map(); // campaignId -> ms of the last rule check
const restrictedSeen = new Set(); // numbers whose restriction already paused their campaigns

/** Pause a running campaign and say why. Returns true if it was running. */
export function autoPause(campaignId, reason) {
  const { changes } = db.prepare("UPDATE campaigns SET status = 'paused', pause_reason = ? WHERE id = ? AND status = 'running'").run(reason.slice(0, 500), campaignId);
  if (changes) logEvent(campaignId, 'error', `Paused by Sadaa: ${reason}`);
  return changes > 0;
}

/**
 * Auto-pause: a restriction on one of the campaign's numbers, or bad signals in its last 100 sends.
 * Runs every 30s per campaign. Returns true if it paused the campaign.
 */
function guard(c, byId, now) {
  for (const sid of parseIds(c.session_ids)) {
    const s = byId.get(sid);
    if (!s?.restriction) { restrictedSeen.delete(sid); continue; }
    if (restrictedSeen.has(sid)) continue;
    // every campaign on this number is paused once per restriction; resuming afterwards is the owner's call
    restrictedSeen.add(sid);
    const why = `WhatsApp restricted ${s.name ?? sid}${typeof s.restriction === 'string' ? ` (${s.restriction})` : ''}. That is the last warning before a ban, so check the message and the list before resuming`;
    for (const other of db.prepare("SELECT id, session_ids FROM campaigns WHERE status = 'running'").all()) {
      if (parseIds(other.session_ids).includes(sid)) autoPause(other.id, why);
    }
    return true;
  }
  if (now - (lastGuard.get(c.id) ?? 0) < GUARD_EVERY_MS) return false;
  lastGuard.set(c.id, now);
  const w = db.prepare(`SELECT COUNT(*) AS attempts, COALESCE(SUM(status = 'sent'), 0) AS sent, COALESCE(SUM(status = 'invalid'), 0) AS invalid,
      COALESCE(SUM(status = 'sent' AND ack_failed = 1), 0) AS ackFailed,
      COALESCE(SUM(status = 'sent' AND EXISTS (SELECT 1 FROM optouts o WHERE o.phone = x.phone AND o.created_at >= x.sent_at)), 0) AS optedOut
    FROM (SELECT phone, status, sent_at, ack_failed FROM recipients WHERE campaign_id = ? AND done_at IS NOT NULL AND done_at >= ?
      AND status IN ('sent', 'invalid', 'failed') ORDER BY done_at DESC LIMIT 100) x`).get(c.id, c.guard_since ?? '');
  const reason = guardReason(w, config.guard);
  return reason ? autoPause(c.id, reason) : false;
}

function bench(sid, campaignId, why) {
  Object.assign(rt(sid), { benchedUntil: Date.now() + config.sessionTripMinutes * 60000, benchWhy: why });
  logEvent(campaignId, 'error', `Session ${sid} benched for ${config.sessionTripMinutes} min: ${why}`);
}

async function processOne(c, rec, sid) {
  const r = rt(sid);
  const delayMs = randInt(Math.max(5, c.min_delay), Math.max(5, c.min_delay, c.max_delay)) * 1000;
  let gap = delayMs; // null = this attempt did not use a send slot
  try {
    if (db.prepare('SELECT 1 FROM optouts WHERE phone = ?').get(rec.phone)) {
      setRecipient(rec.id, 'opted_out', null);
      gap = null;
      return;
    }
    // another campaign may have reached them since this one started
    const hit = recentlyMessaged(rec.phone, c.id, c.skip_recent_days);
    if (hit) {
      setRecipient(rec.id, 'skipped', recentNote(hit));
      gap = null;
      return;
    }

    const variant = pickVariant(c, rec.id);
    let media;
    try {
      media = await loadMedia(c, variant.mediaIndex);
    } catch (e) {
      // a missing attachment would fail every recipient, so stop the campaign instead
      setRecipient(rec.id, 'pending', null);
      db.prepare("UPDATE campaigns SET status = 'paused' WHERE id = ? AND status = 'running'").run(c.id);
      logEvent(c.id, 'error', `Attachment unreadable, campaign paused: ${e.message}`);
      gap = null;
      return;
    }

    let chatId = `${rec.phone}@c.us`;
    const known = db.prepare('SELECT on_whatsapp, wa_id FROM contacts WHERE phone = ? AND checked_at >= ?').get(rec.phone, freshSince());
    if (c.check_numbers && known?.on_whatsapp === 0) {
      setRecipient(rec.id, 'invalid', 'Not on WhatsApp');
      gap = null;
      return;
    }
    if (c.check_numbers && known?.on_whatsapp === 1) {
      if (known.wa_id?.endsWith('@c.us')) chatId = known.wa_id;
    } else if (c.check_numbers) {
      const res = await openwa.checkNumber(sid, rec.phone);
      saveCheck(rec.phone, !!res?.exists, typeof res?.whatsappId === 'string' ? res.whatsappId : null);
      if (!res?.exists) {
        setRecipient(rec.id, 'invalid', 'Not on WhatsApp');
        gap = randInt(2, 5) * 1000;
        return;
      }
      if (typeof res.whatsappId === 'string' && res.whatsappId.endsWith('@c.us')) chatId = res.whatsappId;
    }

    // the campaign may have been paused/cancelled/deleted while we were checking
    if (db.prepare('SELECT status FROM campaigns WHERE id = ?').get(c.id)?.status !== 'running') {
      setRecipient(rec.id, 'pending', null);
      gap = c.check_numbers ? randInt(2, 5) * 1000 : null;
      return;
    }

    let vars = {};
    try { vars = JSON.parse(rec.vars || '{}'); } catch {}
    const text = renderMessage(variant.message, vars);
    if (!media && !text) {
      setRecipient(rec.id, 'failed', 'Message is empty after rendering');
      gap = null;
      return;
    }
    // same key on every retry of this recipient, so OpenWA replays a send that already went out
    const key = `wac-${c.id}-${rec.id}`;
    let res;
    try {
      res = media
        ? await openwa.sendMedia(sid, media.type, { chatId, base64: media.base64, mimetype: media.mimetype, filename: media.filename, caption: text }, key)
        : await openwa.sendText(sid, chatId, text, key);
    } catch (e) {
      e.duringSend = true;
      throw e;
    }

    tx(() => {
      const mid = res?.messageId ?? res?.id ?? null;
      const at = new Date().toISOString();
      db.prepare("UPDATE recipients SET status = 'sent', message_id = ?, msg_key = ?, sent_at = ?, done_at = ?, error = NULL, text = ? WHERE id = ?")
        .run(typeof mid === 'string' ? mid : mid?._serialized ?? null, msgKey(mid), at, at, text, rec.id);
      countSend(sid);
    });
    r.fails = 0;

    const n = (batchCount.get(c.id) ?? 0) + 1;
    batchCount.set(c.id, n);
    if (c.batch_size > 0 && c.batch_pause > 0 && n >= c.batch_size) {
      batchCount.set(c.id, 0);
      const until = new Date(Date.now() + c.batch_pause * 60000).toISOString();
      db.prepare('UPDATE campaigns SET paused_until = ? WHERE id = ?').run(until, c.id);
      logEvent(c.id, 'info', `Resting ${c.batch_pause} min after ${n} messages`);
    }
  } catch (e) {
    try {
      gap = handleError(c, rec, sid, e, gap);
    } catch (e2) {
      console.error('worker: failed to record send error', e2);
    }
  } finally {
    r.busy = false;
    if (gap !== null) r.nextAt = Math.max(r.nextAt ?? 0, Date.now() + gap);
  }
}

export const UNKNOWN_OUTCOME = 'Outcome unknown: it may have been delivered. Check the chat before using Retry failed';

/** Count one message toward a sender's daily limit. Call inside tx. */
export function countSend(sid) {
  const day = localNow().day;
  db.prepare(`INSERT INTO session_daily (session_id, day, count) VALUES (?, ?, 1)
    ON CONFLICT(session_id, day) DO UPDATE SET count = count + 1`).run(sid, day);
  // the first real send starts the number's warm-up (checks don't count)
  if (!sid.startsWith('check:')) db.prepare(`INSERT INTO senders (session_id, first_day) VALUES (?, ?)
    ON CONFLICT(session_id) DO UPDATE SET first_day = COALESCE(first_day, excluded.first_day)`).run(sid, day);
}

/** Applies the error matrix; returns the session gap in ms. */
function handleError(c, rec, sid, e, gap) {
  const status = e instanceof OpenWAError ? e.status : 0;
  const msg = e?.message || String(e);
  const r = rt(sid);

  if (e?.code === 'IDEMPOTENCY_KEY_IN_PROGRESS') {
    // OpenWA is still working on the first attempt with this key; ask again later
    setRecipient(rec.id, 'pending', msg);
    return Math.max(gap ?? 0, 60000);
  }
  // A send that timed out or failed on OpenWA's side may already be on the customer's phone.
  // Sending again risks a duplicate, so stop and let a person decide. Errors before the send can retry.
  if (e?.duringSend && !e.notSent && (status === 0 || status >= 500 || e.code === 'IDEMPOTENCY_OUTCOME_UNKNOWN')) {
    setRecipient(rec.id, 'failed', `${UNKNOWN_OUTCOME} (${msg})`, true);
    logEvent(c.id, 'warn', `${rec.phone} via ${sid}: ${msg}, outcome unknown, not retried`);
    // [UNVERIFIED-OPENWA] ENGINE_PAGE_RELOADING comes from the docs: the browser is restarting, not the number failing
    if (e.code !== 'ENGINE_PAGE_RELOADING' && ++r.fails >= config.sessionFailureTrip) bench(sid, c.id, `${r.fails} sends failed in a row`);
    return Math.max(gap ?? 0, 30000);
  }

  if (status === 429 || e?.code === 'SEND_PACING_LIMITED') {
    const wait = Number(e.retryAfterSeconds) > 0 ? Number(e.retryAfterSeconds) : 600;
    setRecipient(rec.id, 'pending', msg);
    logEvent(c.id, 'warn', `Session ${sid} rate limited, waiting ${wait}s`);
    return Math.max(gap ?? 0, wait * 1000);
  }
  if ([400, 413, 422].includes(status)) {
    setRecipient(rec.id, 'failed', msg);
    logEvent(c.id, 'warn', `${rec.phone}: ${msg}`);
    return gap;
  }
  if ([401, 403, 404].includes(status)) {
    setRecipient(rec.id, 'pending', msg);
    bench(sid, c.id, msg);
    getSessions(true).catch(() => {});
    return gap;
  }

  // network/timeout, 409, 5xx and anything unexpected
  const failed = rec.attempts + 1 >= config.maxAttempts;
  setRecipient(rec.id, failed ? 'failed' : 'pending', msg, true);
  if (e?.code !== 'ENGINE_PAGE_RELOADING') r.fails++;
  logEvent(c.id, 'warn', `${rec.phone} via ${sid}: ${msg}${failed ? ' (giving up)' : ''}`);
  if (r.fails >= config.sessionFailureTrip) bench(sid, c.id, `${r.fails} sends failed in a row`);
  return Math.max(gap ?? 0, 30000);
}
