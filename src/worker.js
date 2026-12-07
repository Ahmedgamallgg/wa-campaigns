import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { db, tx, logEvent } from './db.js';
import { openwa, OpenWAError } from './openwa.js';
import { renderMessage, localNow, inQuietHours, mediaTypeFromMime, randInt } from './utils.js';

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

export function todayCount(sessionId) {
  return db.prepare('SELECT count FROM session_daily WHERE session_id = ? AND day = ?').get(sessionId, localNow().day)?.count ?? 0;
}

export async function loadMedia(campaign) {
  const p = campaign?.media_path;
  if (!p) return null;
  if (!mediaCache.has(p)) mediaCache.set(p, (await fs.readFile(p)).toString('base64'));
  return {
    base64: mediaCache.get(p),
    mimetype: campaign.media_mime || 'application/octet-stream',
    filename: campaign.media_name || path.basename(p),
    type: campaign.media_type || mediaTypeFromMime(campaign.media_mime || ''),
  };
}

export function clearMediaCache(p) {
  if (p) mediaCache.delete(p);
  else mediaCache.clear();
}

export function startWorker() {
  db.prepare("UPDATE recipients SET status = 'pending' WHERE status = 'sending'").run();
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
        && (r.nextAt ?? 0) <= now && !r.benchedUntil && todayCount(id) < c.daily_cap;
    });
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
  if (c.media_path) clearMediaCache(c.media_path);
  logEvent(c.id, 'info', 'Campaign completed');
}

function setRecipient(id, status, error, countAttempt = false) {
  db.prepare(`UPDATE recipients SET status = ?, error = ?, attempts = attempts + ? WHERE id = ?`)
    .run(status, error ?? null, countAttempt ? 1 : 0, id);
}

function bench(sid, campaignId, why) {
  rt(sid).benchedUntil = Date.now() + config.sessionTripMinutes * 60000;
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

    let media;
    try {
      media = await loadMedia(c);
    } catch (e) {
      // a missing attachment would fail every recipient, so stop the campaign instead
      setRecipient(rec.id, 'pending', null);
      db.prepare("UPDATE campaigns SET status = 'paused' WHERE id = ? AND status = 'running'").run(c.id);
      logEvent(c.id, 'error', `Attachment unreadable, campaign paused: ${e.message}`);
      gap = null;
      return;
    }

    let chatId = `${rec.phone}@c.us`;
    if (c.check_numbers) {
      const res = await openwa.checkNumber(sid, rec.phone);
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
    const text = renderMessage(c.message, vars);
    if (!media && !text) {
      setRecipient(rec.id, 'failed', 'Message is empty after rendering');
      gap = null;
      return;
    }
    const res = media
      ? await openwa.sendMedia(sid, media.type, { chatId, base64: media.base64, mimetype: media.mimetype, filename: media.filename, caption: text })
      : await openwa.sendText(sid, chatId, text);

    tx(() => {
      db.prepare("UPDATE recipients SET status = 'sent', message_id = ?, sent_at = ?, error = NULL WHERE id = ?")
        .run(res?.messageId ?? res?.id ?? null, new Date().toISOString(), rec.id);
      db.prepare(`INSERT INTO session_daily (session_id, day, count) VALUES (?, ?, 1)
        ON CONFLICT(session_id, day) DO UPDATE SET count = count + 1`).run(sid, localNow().day);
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

/** Applies the error matrix; returns the session gap in ms. */
function handleError(c, rec, sid, e, gap) {
  const status = e instanceof OpenWAError ? e.status : 0;
  const msg = e?.message || String(e);
  const r = rt(sid);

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
  r.fails++;
  logEvent(c.id, 'warn', `${rec.phone} via ${sid}: ${msg}${failed ? ' (giving up)' : ''}`);
  if (r.fails >= config.sessionFailureTrip) bench(sid, c.id, `${r.fails} consecutive failures`);
  return Math.max(gap ?? 0, 30000);
}
