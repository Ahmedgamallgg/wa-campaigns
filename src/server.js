import express from 'express';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseCsv } from 'csv-parse/sync';
import { readSheet } from 'read-excel-file/node';
import { config, configWarnings } from './config.js';
import { db, tx, logEvent } from './db.js';
import { renderMessage, normalizePhone, mediaTypeFromMime } from './utils.js';
import { openwa, OpenWAError } from './openwa.js';
import { getSessions, getRuntime, resetSession, loadMedia, clearMediaCache, todayCount, startWorker } from './worker.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MEDIA_DIR = path.join(config.dataDir, 'media');
const DAY_MS = 86400000;
const PAGE_SIZE = 50;
const RECIPIENT_STATUSES = ['pending', 'sending', 'sent', 'failed', 'invalid', 'opted_out'];
const PHONE_ALIASES = ['phone', 'number', 'mobile', 'whatsapp', 'tel', 'رقم', 'الرقم', 'موبايل', 'هاتف'];
const STOP_RE = /^(stop|unsubscribe|cancel|الغاء|إلغاء|ايقاف|توقف)$/i;

const app = express();
// only trust X-Forwarded-For from private-network proxies (Traefik on the Docker network), so the login lockout can't be dodged by a forged header
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback, uniquelocal');
app.disable('x-powered-by');

// defParamCharset utf8 so Arabic filenames are not mangled as latin1
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadMb * 1024 * 1024 }, defParamCharset: 'utf8' });

// ---------- helpers ----------

const fail = (status, message) => Object.assign(new Error(message), { status });
const h = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);
const nowIso = () => new Date().toISOString();
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));
const parseJson = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

function str(v, field, max, { required = false } = {}) {
  if (v === undefined || v === null) { if (required) throw fail(400, `${field} is required`); return ''; }
  if (typeof v !== 'string') throw fail(400, `${field} must be a string`);
  if (v.length > max) throw fail(400, `${field} is too long (max ${max})`);
  return v;
}

function int(v, field, min, max = 1e9) {
  const n = Number(v);
  if (v === '' || v === null || typeof v === 'boolean' || !Number.isInteger(n) || n < min || n > max) {
    throw fail(400, `${field} must be an integer between ${min} and ${max}`);
  }
  return n;
}

const statsStmt = db.prepare('SELECT status, COUNT(*) AS n FROM recipients WHERE campaign_id = ? GROUP BY status');
function present(c) {
  const stats = { total: 0, pending: 0, sending: 0, sent: 0, failed: 0, invalid: 0, opted_out: 0 };
  for (const r of statsStmt.all(c.id)) { stats[r.status] = r.n; stats.total += r.n; }
  return { ...c, session_ids: parseJson(c.session_ids, []), stats };
}

const getRow = (id) => db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
const fresh = (id) => present(getRow(id));

function columnsOf(campaignId) {
  return db.prepare(`SELECT j.key FROM recipients r, json_each(r.vars) j WHERE r.campaign_id = ?
    GROUP BY j.key ORDER BY MIN(r.id), MIN(j.id)`).all(campaignId).map((r) => r.key);
}

function requireEditable(c) {
  if (c.status !== 'draft' && c.status !== 'paused') throw fail(409, 'Campaign can only be edited while draft or paused');
}

function removeFile(p) {
  if (!p) return;
  fs.promises.unlink(p).catch((e) => { if (e.code !== 'ENOENT') console.warn(`Could not delete ${p}: ${e.message}`); });
  clearMediaCache(p);
}

function mediaPath(campaignId, originalName) {
  const ext = path.extname(originalName || '').toLowerCase();
  return path.join(MEDIA_DIR, `${campaignId}-${crypto.randomBytes(8).toString('hex')}${/^\.[a-z0-9]{1,8}$/.test(ext) ? ext : '.bin'}`);
}

/** Insert an opt-out and flip matching pending recipients. Returns 1 if newly added. Call inside tx. */
function addOptout(phone, reason) {
  const { changes } = db.prepare('INSERT OR IGNORE INTO optouts (phone, reason) VALUES (?, ?)').run(phone, reason);
  db.prepare("UPDATE recipients SET status = 'opted_out' WHERE phone = ? AND status = 'pending'").run(phone);
  return changes;
}

// ---------- import ----------

function cellStr(c) {
  if (c === null || c === undefined) return '';
  if (c instanceof Date) return Number.isNaN(c.getTime()) ? '' : c.toISOString().slice(0, 10);
  return String(c).trim();
}

/** rows (array of arrays) -> { entries: [{raw, vars}], columns } */
function rowsToEntries(rows, cc) {
  rows = rows.map((r) => (Array.isArray(r) ? r.map(cellStr) : [])).filter((r) => r.some((c) => c !== ''));
  if (!rows.length) return { entries: [], columns: [] };
  const first = rows[0].map((c) => c.toLowerCase());
  // A data row has at least one phone-looking cell; a header row has none (or names a phone alias)
  const hasHeader = first.some((c) => PHONE_ALIASES.includes(c)) || !first.some((c) => normalizePhone(c, cc));
  const width = Math.max(...rows.map((r) => r.length));
  const headers = Array.from({ length: width }, (_, i) => (hasHeader && first[i]) || `col${i + 1}`);
  let phoneIdx = 0;
  if (hasHeader) {
    const exact = PHONE_ALIASES.map((a) => headers.indexOf(a)).find((i) => i >= 0);
    const loose = PHONE_ALIASES.map((a) => headers.findIndex((hd) => hd.includes(a))).find((i) => i >= 0);
    phoneIdx = exact ?? loose ?? 0;
  }
  const columns = headers.filter((_, i) => i !== phoneIdx);
  const entries = (hasHeader ? rows.slice(1) : rows).map((r) => {
    const vars = {};
    headers.forEach((hd, i) => { if (i !== phoneIdx) vars[hd] = (r[i] ?? '').slice(0, 1000); });
    return { raw: r[phoneIdx], vars };
  });
  return { entries, columns };
}

function detectDelimiter(text) {
  const line = text.replace(/^﻿/, '').split(/\r?\n/, 1)[0];
  const counts = [',', ';', '\t'].map((d) => [d, line.split(d).length - 1]);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ',';
}

async function parseUpload(file, cc) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (ext === '.xlsx') {
    let rows;
    try { rows = await readSheet(file.buffer); } catch (e) { throw fail(400, `Could not read Excel file: ${e.message}`); }
    return rowsToEntries(rows, cc);
  }
  if (ext === '.csv' || ext === '.txt') {
    const text = file.buffer.toString('utf8');
    let rows;
    try {
      rows = parseCsv(text, { delimiter: detectDelimiter(text), bom: true, relax_column_count: true, relax_quotes: true, skip_empty_lines: true });
    } catch (e) { throw fail(400, `Could not parse CSV: ${e.message}`); }
    return rowsToEntries(rows, cc);
  }
  throw fail(400, 'Unsupported file type (use .xlsx, .csv or .txt)');
}

function parsePasted(text) {
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (!l) continue;
    const i = l.search(/[,;\t]/);
    const name = i >= 0 ? l.slice(i + 1).trim().slice(0, 1000) : '';
    entries.push({ raw: i >= 0 ? l.slice(0, i) : l, vars: name ? { name } : {} });
  }
  return { entries, columns: entries.some((e) => e.vars.name) ? ['name'] : [] };
}

// ---------- public routes ----------

app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use(express.json({ limit: '10mb' }));

app.post('/webhook/openwa/:token', (req, res) => {
  if (!config.webhookToken || !safeEqual(req.params.token, config.webhookToken)) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
  try { handleWebhook(req.body); } catch (e) { console.error('Webhook handling failed:', e.message); }
});

function handleWebhook(body) {
  if (!body || typeof body !== 'object') return;
  const event = String(body.event ?? body.type ?? '');
  if (event && event !== 'message.received' && event !== 'message') return;
  const m = [body.data, body.payload, body.message].find((v) => v && typeof v === 'object') ?? body;
  if (m.fromMe === true || m.fromMe === 'true' || m.id?.fromMe === true) return;
  if (m.isGroup === true || m.isGroupMsg === true) return;
  const text = [m.body, m.text, m.content].find((v) => typeof v === 'string');
  if (!text || !STOP_RE.test(text.trim().replace(/[.!?؟\s]+$/, ''))) return;
  const ids = [m.from, m.chatId, m.author].filter((v) => typeof v === 'string');
  if (ids.some((v) => v.endsWith('@g.us'))) return;
  const sender = ids[0];
  if (!sender) return;
  const [user, domain = 'c.us'] = sender.split('@');
  // @lid and other ids are not phone numbers; can't map them to a recipient
  if (domain !== 'c.us' && domain !== 's.whatsapp.net') { logEvent(null, 'warn', `STOP reply from unmappable id ${sender.slice(0, 100)}`); return; }
  const phone = user.split(':')[0].replace(/\D/g, '');
  if (phone.length < 8 || phone.length > 15) return;
  const added = tx(() => addOptout(phone, 'STOP reply'));
  if (added) logEvent(null, 'info', `Opt-out via STOP reply: ${phone}`);
}

// ---------- auth ----------

app.use(cookieParser(config.sessionSecret));

const failures = new Map(); // ip -> { count, first }
const LOCK_MS = 10 * 60 * 1000;

app.post('/api/login', (req, res) => {
  if (!config.adminPassword) throw fail(503, 'Login disabled: ADMIN_PASSWORD is not set');
  const now = Date.now();
  if (failures.size > 10000) for (const [ip, f] of failures) if (now - f.first > LOCK_MS) failures.delete(ip);
  let f = failures.get(req.ip);
  if (f && now - f.first > LOCK_MS) { failures.delete(req.ip); f = undefined; }
  if (f && f.count >= 5) throw fail(429, 'Too many failed attempts, try again later');
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!safeEqual(password, config.adminPassword)) {
    failures.set(req.ip, f ? { ...f, count: f.count + 1 } : { count: 1, first: now });
    throw fail(401, 'Wrong password');
  }
  failures.delete(req.ip);
  res.cookie('wa_auth', `ok.${now}`, { signed: true, httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 30 * DAY_MS });
  res.json({ ok: true });
});

app.use('/api', (req, res, next) => {
  const m = /^ok\.(\d+)$/.exec(req.signedCookies?.wa_auth || '');
  if (!m || Date.now() - Number(m[1]) > 30 * DAY_MS) return res.status(401).json({ error: 'Not logged in' });
  next();
});

app.post('/api/logout', (req, res) => {
  res.clearCookie('wa_auth', { httpOnly: true, sameSite: 'lax', secure: req.secure });
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => res.json({ ok: true, tz: config.tz, defaultCountryCode: config.defaultCountryCode, warnings: configWarnings() }));

// ---------- sessions ----------

app.get('/api/sessions', h(async (req, res) => {
  const list = await getSessions(req.query.refresh === '1');
  const rt = getRuntime();
  res.json({
    sessions: list.map((s) => ({
      id: s.id, name: s.name ?? s.id, status: s.status, phone: s.phone ?? null, pushName: s.pushName ?? null,
      restriction: s.restriction ?? null, lastError: s.lastError ?? null, sentToday: todayCount(s.id),
      runtime: rt[s.id] ?? { nextAt: null, fails: 0, benchedUntil: null, busy: false },
    })),
  });
}));

app.post('/api/sessions/:sid/reset', (req, res) => {
  resetSession(str(req.params.sid, 'session id', 200));
  res.json({ ok: true });
});

// ---------- campaigns ----------

app.param('id', (req, res, next, val) => {
  const id = Number(val);
  if (!/^\d+$/.test(val) || !Number.isSafeInteger(id)) return next(fail(400, 'Invalid campaign id'));
  req.campaign = getRow(id);
  next(req.campaign ? undefined : fail(404, 'Campaign not found'));
});

app.get('/api/campaigns', (req, res) => {
  res.json({ campaigns: db.prepare('SELECT * FROM campaigns ORDER BY id DESC').all().map(present) });
});

app.post('/api/campaigns', h(async (req, res) => {
  const name = str(req.body?.name, 'name', 200).trim() || 'Untitled';
  let sessionIds = [];
  try { sessionIds = (await getSessions()).filter((s) => s.status === 'ready').map((s) => s.id); }
  catch (e) { console.warn(`Could not load sessions for new campaign: ${e.message}`); }
  const { lastInsertRowid } = db.prepare('INSERT INTO campaigns (name, session_ids) VALUES (?, ?)').run(name, JSON.stringify(sessionIds));
  res.json({ campaign: fresh(Number(lastInsertRowid)) });
}));

app.get('/api/campaigns/:id', (req, res) => {
  const c = req.campaign;
  const status = req.query.status ? String(req.query.status) : '';
  if (status && !RECIPIENT_STATUSES.includes(status)) throw fail(400, 'Invalid status filter');
  const where = status ? 'campaign_id = ? AND status = ?' : 'campaign_id = ?';
  const params = status ? [c.id, status] : [c.id];
  const filteredTotal = db.prepare(`SELECT COUNT(*) AS n FROM recipients WHERE ${where}`).get(...params).n;
  const pages = Math.max(1, Math.ceil(filteredTotal / PAGE_SIZE));
  const page = Math.min(req.query.page ? int(req.query.page, 'page', 1) : 1, pages);
  const recipients = db.prepare(`SELECT id, phone, vars, status, session_id, message_id, error, attempts, sent_at
    FROM recipients WHERE ${where} ORDER BY id LIMIT ? OFFSET ?`).all(...params, PAGE_SIZE, (page - 1) * PAGE_SIZE)
    .map((r) => ({ ...r, vars: parseJson(r.vars, {}) }));
  const events = db.prepare('SELECT id, level, message, created_at FROM events WHERE campaign_id = ? ORDER BY id DESC LIMIT 50').all(c.id);
  res.json({ campaign: present(c), recipients, page, pages, filteredTotal, events, columns: columnsOf(c.id) });
});

const HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

app.put('/api/campaigns/:id', (req, res) => {
  const c = req.campaign;
  requireEditable(c);
  const b = req.body || {};
  const v = { ...c };
  if ('name' in b) v.name = str(b.name, 'name', 200).trim() || 'Untitled';
  if ('message' in b) v.message = str(b.message, 'message', 20000);
  if ('session_ids' in b) {
    if (!Array.isArray(b.session_ids) || b.session_ids.length > 100) throw fail(400, 'session_ids must be an array');
    v.session_ids = JSON.stringify([...new Set(b.session_ids.map((s) => str(s, 'session id', 200, { required: true })))]);
  }
  for (const [k, min] of [['min_delay', 5], ['max_delay', 5], ['daily_cap', 1], ['batch_size', 1], ['batch_pause', 0]]) {
    if (k in b) v[k] = int(b[k], k, min, k === 'daily_cap' || k === 'batch_size' ? 100000 : 86400);
  }
  if (v.max_delay < v.min_delay) throw fail(400, 'max_delay must be >= min_delay');
  for (const k of ['quiet_start', 'quiet_end']) {
    if (k in b) {
      const s = str(b[k], k, 5);
      if (s && !HM_RE.test(s)) throw fail(400, `${k} must be HH:MM or empty`);
      v[k] = s;
    }
  }
  if ('check_numbers' in b) {
    if (![true, false, 0, 1, '0', '1'].includes(b.check_numbers)) throw fail(400, 'check_numbers must be 0/1');
    v.check_numbers = b.check_numbers === true || b.check_numbers === 1 || b.check_numbers === '1' ? 1 : 0;
  }
  if ('scheduled_at' in b) {
    if (b.scheduled_at === null || b.scheduled_at === '') v.scheduled_at = null;
    else {
      const d = new Date(str(b.scheduled_at, 'scheduled_at', 40));
      if (Number.isNaN(d.getTime())) throw fail(400, 'scheduled_at must be an ISO date');
      v.scheduled_at = d.toISOString();
    }
  }
  db.prepare(`UPDATE campaigns SET name = ?, message = ?, session_ids = ?, min_delay = ?, max_delay = ?, daily_cap = ?,
    batch_size = ?, batch_pause = ?, quiet_start = ?, quiet_end = ?, check_numbers = ?, scheduled_at = ? WHERE id = ?`)
    .run(v.name, v.message, v.session_ids, v.min_delay, v.max_delay, v.daily_cap, v.batch_size, v.batch_pause,
      v.quiet_start, v.quiet_end, v.check_numbers, v.scheduled_at, c.id);
  res.json({ campaign: fresh(c.id) });
});

app.post('/api/campaigns/:id/start', (req, res) => {
  const c = req.campaign;
  if (c.status === 'running') throw fail(409, 'Campaign is already running');
  if (!c.message.trim() && !c.media_path) throw fail(400, 'Add a message or an attachment first');
  if (!parseJson(c.session_ids, []).length) throw fail(400, 'Select at least one session');
  const pending = db.prepare("SELECT COUNT(*) AS n FROM recipients WHERE campaign_id = ? AND status = 'pending'").get(c.id).n;
  if (!pending) throw fail(400, 'No pending recipients');
  db.prepare("UPDATE campaigns SET status = 'running', started_at = COALESCE(started_at, ?), paused_until = NULL, finished_at = NULL WHERE id = ?")
    .run(nowIso(), c.id);
  logEvent(c.id, 'info', `Campaign started (${pending} pending)`);
  res.json({ campaign: fresh(c.id) });
});

app.post('/api/campaigns/:id/pause', (req, res) => {
  const c = req.campaign;
  if (c.status !== 'running') throw fail(409, 'Campaign is not running');
  db.prepare("UPDATE campaigns SET status = 'paused' WHERE id = ?").run(c.id);
  logEvent(c.id, 'info', 'Campaign paused');
  res.json({ campaign: fresh(c.id) });
});

app.post('/api/campaigns/:id/cancel', (req, res) => {
  const c = req.campaign;
  if (c.status === 'cancelled' || c.status === 'completed') throw fail(409, `Campaign is already ${c.status}`);
  db.prepare("UPDATE campaigns SET status = 'cancelled', finished_at = ? WHERE id = ?").run(nowIso(), c.id);
  logEvent(c.id, 'info', 'Campaign cancelled');
  res.json({ campaign: fresh(c.id) });
});

app.post('/api/campaigns/:id/retry-failed', (req, res) => {
  const c = req.campaign;
  const retried = tx(() => {
    const { changes } = db.prepare("UPDATE recipients SET status = 'pending', attempts = 0, error = NULL WHERE campaign_id = ? AND status = 'failed'").run(c.id);
    if (changes && (c.status === 'completed' || c.status === 'cancelled')) {
      db.prepare("UPDATE campaigns SET status = 'paused', finished_at = NULL WHERE id = ?").run(c.id);
    }
    return changes;
  });
  if (retried) logEvent(c.id, 'info', `${retried} failed recipients queued for retry`);
  res.json({ campaign: fresh(c.id), retried });
});

app.post('/api/campaigns/:id/duplicate', (req, res) => {
  const c = req.campaign;
  const src = c.media_path && fs.existsSync(c.media_path) ? c.media_path : null;
  const id = tx(() => {
    const newId = Number(db.prepare(`INSERT INTO campaigns (name, message, session_ids, min_delay, max_delay, daily_cap, batch_size,
      batch_pause, quiet_start, quiet_end, check_numbers) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(`${c.name} (copy)`.slice(0, 200), c.message, c.session_ids, c.min_delay, c.max_delay, c.daily_cap, c.batch_size,
        c.batch_pause, c.quiet_start, c.quiet_end, c.check_numbers).lastInsertRowid);
    if (src) {
      const dest = mediaPath(newId, src);
      fs.copyFileSync(src, dest);
      db.prepare('UPDATE campaigns SET media_path = ?, media_mime = ?, media_name = ?, media_type = ? WHERE id = ?')
        .run(dest, c.media_mime, c.media_name, c.media_type, newId);
    }
    return newId;
  });
  res.json({ campaign: fresh(id) });
});

app.delete('/api/campaigns/:id', (req, res) => {
  const c = req.campaign;
  if (c.status === 'running') throw fail(409, 'Pause or cancel the campaign before deleting it');
  tx(() => {
    db.prepare('DELETE FROM recipients WHERE campaign_id = ?').run(c.id);
    db.prepare('DELETE FROM events WHERE campaign_id = ?').run(c.id);
    db.prepare('DELETE FROM campaigns WHERE id = ?').run(c.id);
  });
  removeFile(c.media_path);
  res.json({ ok: true });
});

// ---------- recipients ----------

app.post('/api/campaigns/:id/recipients', upload.single('file'), h(async (req, res) => {
  const c = req.campaign;
  const ccRaw = String(req.body?.countryCode ?? '').replace(/\D/g, '');
  if (ccRaw.length > 4) throw fail(400, 'Invalid country code');
  const cc = ccRaw || config.defaultCountryCode;
  let parsed;
  if (req.file) parsed = await parseUpload(req.file, cc);
  else if (typeof req.body?.text === 'string' && req.body.text.trim()) parsed = parsePasted(req.body.text);
  else throw fail(400, 'Upload a file or paste numbers');

  const result = { added: 0, duplicates: 0, invalid: 0, optedOut: 0, columns: parsed.columns };
  const isOptedOut = db.prepare('SELECT 1 FROM optouts WHERE phone = ?');
  const insert = db.prepare('INSERT OR IGNORE INTO recipients (campaign_id, phone, vars, status) VALUES (?, ?, ?, ?)');
  tx(() => {
    for (const e of parsed.entries) {
      const phone = normalizePhone(e.raw, cc);
      if (!phone) { result.invalid++; continue; }
      const opted = !!isOptedOut.get(phone);
      if (!insert.run(c.id, phone, JSON.stringify(e.vars), opted ? 'opted_out' : 'pending').changes) result.duplicates++;
      else if (opted) result.optedOut++;
      else result.added++;
    }
  });
  logEvent(c.id, 'info', `Imported ${result.added} recipients (${result.duplicates} duplicates, ${result.invalid} invalid, ${result.optedOut} opted out)`);
  res.json(result);
}));

app.delete('/api/campaigns/:id/recipients', (req, res) => {
  const status = req.query.status ? String(req.query.status) : 'pending';
  if (!['pending', 'failed', 'invalid', 'opted_out'].includes(status)) throw fail(400, 'Invalid status');
  const { changes } = db.prepare('DELETE FROM recipients WHERE campaign_id = ? AND status = ?').run(req.campaign.id, status);
  res.json({ deleted: changes });
});

app.get('/api/campaigns/:id/export.csv', (req, res) => {
  const c = req.campaign;
  const cols = columnsOf(c.id);
  const esc = (v) => { let s = v === null || v === undefined ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // block spreadsheet formula injection
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [['phone', 'status', 'session_id', 'message_id', 'error', 'attempts', 'sent_at', ...cols].map(esc).join(',')];
  for (const r of db.prepare('SELECT * FROM recipients WHERE campaign_id = ? ORDER BY id').iterate(c.id)) {
    const vars = parseJson(r.vars, {});
    lines.push([r.phone, r.status, r.session_id, r.message_id, r.error, r.attempts, r.sent_at, ...cols.map((k) => vars[k])].map(esc).join(','));
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.attachment(`campaign-${c.id}.csv`);
  res.send(`﻿${lines.join('\r\n')}\r\n`);
});

// ---------- media ----------

app.post('/api/campaigns/:id/media', upload.single('file'), h(async (req, res) => {
  const c = req.campaign;
  requireEditable(c);
  if (!req.file) throw fail(400, 'No file uploaded');
  const mime = req.file.mimetype || 'application/octet-stream';
  const asDocument = req.body?.asDocument === '1' || req.body?.asDocument === 'true';
  const dest = mediaPath(c.id, req.file.originalname);
  await fs.promises.writeFile(dest, req.file.buffer);
  db.prepare('UPDATE campaigns SET media_path = ?, media_mime = ?, media_name = ?, media_type = ? WHERE id = ?')
    .run(dest, mime, (req.file.originalname || path.basename(dest)).slice(0, 200), asDocument ? 'document' : mediaTypeFromMime(mime), c.id);
  if (c.media_path && c.media_path !== dest) removeFile(c.media_path);
  res.json({ campaign: fresh(c.id) });
}));

app.delete('/api/campaigns/:id/media', (req, res) => {
  const c = req.campaign;
  requireEditable(c);
  db.prepare('UPDATE campaigns SET media_path = NULL, media_mime = NULL, media_name = NULL, media_type = NULL WHERE id = ?').run(c.id);
  removeFile(c.media_path);
  res.json({ campaign: fresh(c.id) });
});

app.get('/api/campaigns/:id/media', (req, res, next) => {
  const c = req.campaign;
  if (!c.media_path) throw fail(404, 'No attachment');
  res.type(c.media_mime || 'application/octet-stream');
  res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(c.media_name || 'file')}`);
  res.sendFile(path.resolve(c.media_path), (err) => { if (err && !res.headersSent) next(fail(404, 'Attachment file missing')); });
});

// ---------- preview & test ----------

app.post('/api/preview', (req, res) => {
  const message = str(req.body?.message, 'message', 20000);
  let rows = [];
  if (req.body?.campaignId !== undefined && req.body.campaignId !== null && req.body.campaignId !== '') {
    const id = int(req.body.campaignId, 'campaignId', 1, Number.MAX_SAFE_INTEGER);
    rows = db.prepare('SELECT vars FROM recipients WHERE campaign_id = ? ORDER BY RANDOM() LIMIT 3').all(id).map((r) => parseJson(r.vars, {}));
  }
  res.json({ previews: [0, 1, 2].map((i) => renderMessage(message, rows.length ? rows[i % rows.length] : {})) });
});

app.post('/api/campaigns/:id/test', h(async (req, res) => {
  const c = req.campaign;
  const phone = normalizePhone(str(req.body?.phone, 'phone', 40, { required: true }));
  if (!phone) throw fail(400, 'Invalid phone number');
  if (!c.message.trim() && !c.media_path) throw fail(400, 'Add a message or an attachment first');
  const selected = parseJson(c.session_ids, []);
  const sessions = await getSessions();
  const sid = selected.find((id) => sessions.some((s) => s.id === id && s.status === 'ready'));
  if (!sid) throw fail(409, 'No selected session is ready');
  let chatId = `${phone}@c.us`;
  try {
    const r = await openwa.checkNumber(sid, phone);
    if (typeof r?.whatsappId === 'string' && r.whatsappId.endsWith('@c.us')) chatId = r.whatsappId;
  } catch { /* test send goes out anyway */ }
  const text = renderMessage(c.message, {});
  const media = await loadMedia(c);
  const r = media
    ? await openwa.sendMedia(sid, media.type, { chatId, base64: media.base64, mimetype: media.mimetype, filename: media.filename, caption: text })
    : await openwa.sendText(sid, chatId, text);
  logEvent(c.id, 'info', `Test message sent to ${phone} via ${sid}`);
  res.json({ ok: true, messageId: r?.messageId ?? r?.id ?? null, text });
}));

// ---------- opt-outs ----------

app.get('/api/optouts', (req, res) => {
  res.json({ optouts: db.prepare('SELECT phone, reason, created_at FROM optouts ORDER BY created_at DESC').all() });
});

app.post('/api/optouts', (req, res) => {
  const text = str(req.body?.text, 'text', 2_000_000, { required: true });
  const reason = str(req.body?.reason, 'reason', 200).trim() || 'manual';
  const phones = text.split(/\r?\n/).map((l) => normalizePhone(l)).filter(Boolean);
  const added = tx(() => phones.reduce((n, p) => n + addOptout(p, reason), 0));
  res.json({ added });
});

app.delete('/api/optouts/:phone', (req, res) => {
  const phone = String(req.params.phone).replace(/\D/g, '');
  if (!phone) throw fail(400, 'Invalid phone');
  db.prepare('DELETE FROM optouts WHERE phone = ?').run(phone);
  res.json({ ok: true });
});

// ---------- static & errors ----------

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use(express.static(PUBLIC_DIR));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof OpenWAError) return res.status(502).json({ error: err.message });
  if (err instanceof multer.MulterError) {
    return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
      .json({ error: err.code === 'LIMIT_FILE_SIZE' ? `File too large (max ${config.maxUploadMb} MB)` : err.message });
  }
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: err.message || 'Internal error' });
});

app.listen(config.port, () => {
  console.log(`WA Campaigns listening on :${config.port}`);
  for (const w of configWarnings()) console.warn(`Config warning: ${w}`);
  startWorker();
});

export default app;
