import express from 'express';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseCsv } from 'csv-parse/sync';
import { readSheet } from 'read-excel-file/node';
import { config, configWarnings } from './config.js';
import { db, tx, logEvent, freshSince } from './db.js';
import qrcode from 'qrcode-generator';
import { aiEnabled, aiName, aiProblem, aiConfig, classifyReply, reviewMessage, draftReply, rephrase, TONES, STOP_LABELS, AiNeedsHuman, PROVIDERS, useSettings, chatgptAccount, saveChatgptCredentials, disconnectChatgpt, chatgptSaved, listModels } from './ai.js';
import { PORT as CHATGPT_PORT, startLogin, finishLogin } from './chatgpt-login.js';
import { replyIntent, messageChecks, renderMessage, fillVars, localNow, inQuietHours, normalizePhone, savedContactPhone, parsePhone, likelyCountry, whyInvalid, isSupportedCountry, getCountryCallingCode, mediaTypeFromMime, msgKey, ackLevel, warmupCap, WARMUP_DAYS } from './utils.js';
import { openwa, OpenWAError } from './openwa.js';
import { getSessions, getRuntime, resetSession, loadMedia, mediaList, messageList, pickVariant, clearMediaCache, todayCount, startWorker, stopWorker, waitIdle, reserveSession, releaseSession, countSend, warmup, recentlyMessaged, recentNote } from './worker.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MEDIA_DIR = path.join(config.dataDir, 'media');
const DAY_MS = 86400000;
const PAGE_SIZE = 50;
const RECIPIENT_STATUSES = ['pending', 'sending', 'sent', 'failed', 'invalid', 'opted_out', 'skipped'];
const PHONE_ALIASES = ['phone', 'number', 'mobile', 'whatsapp', 'tel', 'رقم', 'الرقم', 'موبايل', 'هاتف'];
const JOIN_WORD = 'اشترك';
const JOIN_WELCOME_DEFAULT = 'أهلًا بيك! تم اشتراكك وهتوصلك عروضنا على الرقم ده.\nلو مش عايز رسايل تاني ابعت إلغاء في أي وقت.';
const NAME_KEYS = /^(name|full ?name|first ?name|customer|client|الاسم|اسم|اسم العميل)$/i;

const app = express();
// only trust X-Forwarded-For from private-network proxies (Traefik on the Docker network), so the login lockout can't be dodged by a forged header
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback, uniquelocal');
app.disable('x-powered-by');

// defParamCharset utf8 so Arabic filenames are not mangled as latin1
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadMb * 1024 * 1024 }, defParamCharset: 'utf8' });
// attachments stream straight to their final file instead of sitting in RAM (up to MAX_UPLOAD_MB each); lists above need the bytes in memory to parse
const mediaUpload = multer({
  storage: multer.diskStorage({ destination: MEDIA_DIR, filename: (req, file, cb) => cb(null, path.basename(mediaPath(req.campaign.id, file.originalname))) }),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024 }, defParamCharset: 'utf8',
});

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
// pending recipients whose WhatsApp check is missing or older than a week
const uncheckedStmt = db.prepare(`SELECT COUNT(*) AS n FROM recipients r LEFT JOIN contacts k ON k.phone = r.phone
  WHERE r.campaign_id = ? AND r.status = 'pending' AND (k.checked_at IS NULL OR k.checked_at < ?)`);
// delivery ticks (message.ack) and replies for the Sent → Delivered → Read → Replied funnel
const followStmt = db.prepare(`SELECT COALESCE(SUM(followup_status = 'sent'), 0) AS sent, COALESCE(SUM(followup_status = 'skipped'), 0) AS skipped,
  COALESCE(SUM(followup_status = 'failed'), 0) AS failed, COALESCE(SUM(followup_status IS NULL), 0) AS waiting
  FROM recipients WHERE campaign_id = ? AND status = 'sent'`);
const ticksStmt = db.prepare(`SELECT COUNT(delivered_at) AS delivered, COUNT(read_at) AS read, COALESCE(SUM(ack_failed), 0) AS ack_failed,
  COALESCE(SUM(EXISTS (SELECT 1 FROM replies p WHERE p.phone = x.phone AND p.direction = 'in' AND p.created_at >= x.sent_at)), 0) AS replied
  FROM recipients x WHERE x.campaign_id = ? AND x.status = 'sent'`);
function present(c) {
  const stats = { total: 0, pending: 0, sending: 0, sent: 0, failed: 0, invalid: 0, opted_out: 0, skipped: 0 };
  for (const r of statsStmt.all(c.id)) { stats[r.status] = r.n; stats.total += r.n; }
  stats.unchecked = uncheckedStmt.get(c.id, freshSince()).n;
  Object.assign(stats, ticksStmt.get(c.id));
  if (c.followup_on || c.followup_text) stats.followup = followStmt.get(c.id);
  return { ...c, session_ids: parseJson(c.session_ids, []), alt_messages: parseJson(c.alt_messages, []),
    alt_media: parseJson(c.alt_media, []).map(({ name, type }) => ({ name, type })), stats,
    review: parseJson(c.review, null), reviewed: c.review_hash === versionsHash(c) };
}

/** Changes whenever any message version changes, so an old review stops counting. */
const versionsHash = (c) => crypto.createHash('sha256').update(JSON.stringify(messageList(c))).digest('hex');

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
function rowsToEntries(rows) {
  // keep each row's number in the file so skipped rows can be pointed out
  const nums = [];
  rows = rows.map((r, i) => [Array.isArray(r) ? r.map(cellStr) : [], i + 1]).filter(([r]) => r.some((c) => c !== '')).map(([r, n]) => { nums.push(n); return r; });
  if (!rows.length) return { entries: [], columns: [] };
  const first = rows[0].map((c) => c.toLowerCase());
  // A data row has at least one phone-looking cell; a header row has none (or names a phone alias)
  const hasHeader = first.some((c) => PHONE_ALIASES.includes(c)) || !first.some((c) => normalizePhone(c));
  const width = Math.max(...rows.map((r) => r.length));
  const headers = Array.from({ length: width }, (_, i) => (hasHeader && first[i]) || `col${i + 1}`);
  let phoneIdx = 0;
  if (hasHeader) {
    const exact = PHONE_ALIASES.map((a) => headers.indexOf(a)).find((i) => i >= 0);
    const loose = PHONE_ALIASES.map((a) => headers.findIndex((hd) => hd.includes(a))).find((i) => i >= 0);
    phoneIdx = exact ?? loose ?? 0;
  }
  const columns = headers.filter((_, i) => i !== phoneIdx);
  const entries = (hasHeader ? rows.slice(1) : rows).map((r, i) => {
    const vars = {};
    headers.forEach((hd, i) => { if (i !== phoneIdx) vars[hd] = (r[i] ?? '').slice(0, 1000); });
    return { raw: r[phoneIdx], vars, row: nums[hasHeader ? i + 1 : i] };
  });
  return { entries, columns, phoneColumn: { letter: colLetter(phoneIdx), name: hasHeader ? headers[phoneIdx] : '' },
    columnLetters: Object.fromEntries(headers.map((hd, i) => [hd, colLetter(i)])) };
}

const colLetter = (i) => (i >= 26 ? colLetter(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26));

function detectDelimiter(text) {
  const line = text.replace(/^﻿/, '').split(/\r?\n/, 1)[0];
  const counts = [',', ';', '\t'].map((d) => [d, line.split(d).length - 1]);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ',';
}

async function parseUpload(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (ext === '.xlsx') {
    let rows;
    try { rows = await readSheet(file.buffer); } catch (e) { throw fail(400, `Could not read Excel file: ${e.message}`); }
    return rowsToEntries(rows);
  }
  if (ext === '.csv' || ext === '.txt') {
    const text = file.buffer.toString('utf8');
    let rows;
    try {
      rows = parseCsv(text, { delimiter: detectDelimiter(text), bom: true, relax_column_count: true, relax_quotes: true, skip_empty_lines: false }); // blank rows dropped later, row numbers kept
    } catch (e) { throw fail(400, `Could not parse CSV: ${e.message}`); }
    return rowsToEntries(rows);
  }
  throw fail(400, 'Unsupported file type (use .xlsx, .csv or .txt)');
}

const STAGES = ['interested', 'ordered', 'paid', 'lost'];

/** Validated { stage, tag } filter for contacts. stage 'none' = no stage set; '' = any. */
function contactFilter(q) {
  const stage = String(q?.stage ?? '').trim();
  if (stage && stage !== 'none' && !STAGES.includes(stage)) throw fail(400, 'Unknown stage');
  return { stage, tag: String(q?.tag ?? '').trim().slice(0, 40) };
}

/** SQL WHERE parts for a contact filter on alias k. */
function contactWhere({ stage, tag }) {
  const where = [];
  const args = [];
  if (stage) { where.push('k.stage = ?'); args.push(stage === 'none' ? '' : stage); }
  if (tag) { where.push('EXISTS (SELECT 1 FROM json_each(k.tags) t WHERE t.value = ? COLLATE NOCASE)'); args.push(tag); }
  return { where, args };
}

/** Import entries from the contact book by stage and tag, in the same shape as a pasted list. */
function fromContacts(q) {
  const f = contactFilter(q);
  if (!f.stage && !f.tag) throw fail(400, 'Pick a stage or a tag');
  const { where, args } = contactWhere(f);
  const rows = db.prepare(`SELECT k.phone, k.name, k.vars FROM contacts k WHERE ${where.join(' AND ')} ORDER BY k.updated_at DESC LIMIT 50000`).all(...args);
  if (!rows.length) throw fail(400, 'No contacts have that stage and tag');
  const columns = new Set();
  const entries = rows.map((k, i) => {
    const vars = { ...parseJson(k.vars, {}), ...(k.name ? { name: k.name } : {}) };
    Object.keys(vars).forEach((c) => columns.add(c));
    return { raw: `+${k.phone}`, row: i + 1, vars };
  });
  return { entries, columns: [...columns], fromContacts: true };
}

function parsePasted(text) {
  const entries = [];
  for (const [n, line] of text.split(/\r?\n/).entries()) {
    const l = line.trim();
    if (!l) continue;
    const i = l.search(/[,;\t]/);
    const name = i >= 0 ? l.slice(i + 1).trim().slice(0, 1000) : '';
    entries.push({ raw: i >= 0 ? l.slice(0, i) : l, vars: name ? { name } : {}, row: n + 1 });
  }
  return { entries, columns: entries.some((e) => e.vars.name) ? ['name'] : [] };
}

// ---------- public routes ----------

// the page can't be framed (clickjacking) and responses aren't sniffed into another type
app.use((req, res, next) => {
  res.set({ 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  next();
});

/**
 * Block cross-site requests that change things: the login cookie is SameSite=Lax, which still lets a
 * sibling subdomain POST with it. Browsers send Sec-Fetch-Site or Origin; tools like curl send neither and pass.
 */
export function crossSite(req) {
  const site = req.get('sec-fetch-site');
  if (site) return site !== 'same-origin' && site !== 'none';
  const origin = req.get('origin');
  if (!origin) return false;
  try { return new URL(origin).host !== req.get('host'); } catch { return true; }
}
app.use('/api', (req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && crossSite(req)) return res.status(403).json({ error: 'Cross-site request blocked' });
  next();
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

// small bodies for anyone who isn't logged in; the 10 MB parser runs only after the token or login check
const smallJson = express.json({ limit: '100kb' });
const bigJson = express.json({ limit: '10mb' });

const webhookAuth = (req, res, next) => (config.webhookToken && safeEqual(req.params.token, config.webhookToken) ? next() : res.status(404).json({ error: 'Not found' }));
app.post('/webhook/openwa/:token', webhookAuth, bigJson, (req, res) => {
  res.json({ ok: true });
  handleWebhook(req.body).catch((e) => console.error('Webhook handling failed:', e.message));
});

/** Phone digits for a webhook sender, or null. @lid senders need senderPhone or a lookup in OpenWA. */
async function senderPhone(sender, m, sessionId) {
  const [user, domain = 'c.us'] = sender.split('@');
  let digits = domain === 'c.us' || domain === 's.whatsapp.net' ? user.split(':')[0] : null;
  // [UNVERIFIED-OPENWA] field names from the docs; capture a real message.received before go-live
  digits ??= [m.senderPhone, m.sender?.phone, m.sender?.phoneNumber].find((v) => typeof v === 'string' || typeof v === 'number');
  if (!digits && domain === 'lid' && sessionId) {
    try {
      const r = await openwa.phoneForLid(sessionId, sender);
      digits = [r?.phone, r?.phoneNumber, r?.number, typeof r === 'string' ? r : null].find(Boolean);
    } catch (e) { logEvent(null, 'warn', `Could not look up ${sender.slice(0, 100)}: ${e.message}`); }
  }
  const phone = String(digits ?? '').replace(/\D/g, '');
  return phone.length >= 8 && phone.length <= 15 ? phone : null;
}

async function handleWebhook(body) {
  if (!body || typeof body !== 'object') return;
  const event = String(body.event ?? body.type ?? '');
  if (event === 'message.ack' || event === 'message.failed') return recordAck(event, body);
  if (event && event !== 'message.received' && event !== 'message') return;
  const m = [body.data, body.payload, body.message].find((v) => v && typeof v === 'object') ?? body;
  if (m.fromMe === true || m.fromMe === 'true' || m.id?.fromMe === true) return;
  if (m.isGroup === true || m.isGroupMsg === true) return;
  const text = [m.body, m.text, m.content].find((v) => typeof v === 'string');
  const intent = replyIntent(text);
  // shortcut: [UNVERIFIED-OPENWA] hasMedia/type are whatsapp-web.js names; check them against a captured message.received
  const media = !text?.trim() && (m.hasMedia === true || ['image', 'video', 'audio', 'ptt', 'document', 'sticker'].includes(m.type));
  if (!intent && !text?.trim() && !media) return;
  const join = intent === 'join';
  const ids = [m.from, m.chatId, m.author].filter((v) => typeof v === 'string');
  if (ids.some((v) => v.endsWith('@g.us'))) return;
  const sender = ids[0];
  if (!sender) return;
  const name = String(m.pushName ?? m.notifyName ?? m.sender?.pushName ?? '').slice(0, 200);
  const phone = await senderPhone(sender, m, body.sessionId ?? body.session ?? m.sessionId);
  if (!intent) {
    // only replies from people a campaign reached; private chats on the same number stay private
    if (!phone || !wasMessaged(phone)) return;
    const body = media ? `(${m.type === 'ptt' ? 'voice note' : m.type || 'attachment'}, open WhatsApp to see it)` : text.slice(0, 2000);
    const sort = aiEnabled() && !media;
    const { lastInsertRowid } = db.prepare('INSERT INTO replies (phone, name, text, status) VALUES (?, ?, ?, ?)').run(phone, name, body, sort ? 'pending' : 'none');
    if (sort) await sortReply(Number(lastInsertRowid));
    return;
  }
  if (!phone) {
    // never drop an opt-out silently: keep it for a person to handle on the Opt-outs page
    db.prepare('INSERT INTO unmapped_replies (sender, intent, text, name) VALUES (?, ?, ?, ?)').run(sender.slice(0, 200), intent, text.slice(0, 500), name);
    logEvent(null, 'warn', `${join ? 'Join' : 'STOP'} message from ${sender.slice(0, 100)} needs a manual check: no phone number`);
    return;
  }
  if (join) {
    // they asked to hear from you, so an earlier opt-out no longer applies
    tx(() => {
      db.prepare(`INSERT INTO contacts (phone, name, source, consent) VALUES (?, ?, 'join link', 'join link')
        ON CONFLICT(phone) DO UPDATE SET consent = 'join link', name = CASE WHEN contacts.name = '' THEN excluded.name ELSE contacts.name END,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(phone, name);
      db.prepare('DELETE FROM optouts WHERE phone = ?').run(phone);
    });
    logEvent(null, 'info', `Joined via link: ${phone}${name ? ` (${name})` : ''}`);
    sendWelcome(body.sessionId ?? body.session ?? m.sessionId, sender, phone);
    return;
  }
  const added = tx(() => addOptout(phone, 'STOP reply'));
  if (added) logEvent(null, 'info', `Opt-out via STOP reply: ${phone}`);
  // the inbox shows it in the thread, already dealt with
  if (wasMessaged(phone)) db.prepare("INSERT INTO replies (phone, name, text, label, reason, status, opted_out, handled) VALUES (?, ?, ?, 'opt_out', 'STOP word', 'none', ?, 1)")
    .run(phone, name, text.slice(0, 2000), added ? 1 : 0);
}

/** Delivery ticks: message.ack (and message.failed) for a campaign message mark it delivered, read or failed. */
function recordAck(event, body) {
  const m = [body.data, body.payload, body.message].find((v) => v && typeof v === 'object') ?? body;
  // [UNVERIFIED-OPENWA] field names follow whatsapp-web.js; capture a real message.ack before trusting the funnel
  const key = msgKey(m.id ?? m.messageId ?? m.msgId ?? m.key?.id);
  const level = event === 'message.failed' ? -1 : ackLevel(m.ack ?? m.status ?? m.ackName);
  if (!key || level === null) return;
  if (level === -1) db.prepare("UPDATE recipients SET ack_failed = 1 WHERE msg_key = ? AND status = 'sent'").run(key);
  else if (level >= 2) {
    db.prepare(`UPDATE recipients SET ack_failed = 0, delivered_at = COALESCE(delivered_at, ?1),
      read_at = CASE WHEN ?2 >= 3 THEN COALESCE(read_at, ?1) ELSE read_at END WHERE msg_key = ?3 AND status = 'sent'`).run(nowIso(), level, key);
  }
}

/** The automatic reply to someone who joined by QR: on unless the owner turned it off. */
function joinWelcome() {
  const s = savedSettings();
  return { on: s.JOIN_WELCOME_ON !== '0', text: s.JOIN_WELCOME ?? JOIN_WELCOME_DEFAULT };
}

// shortcut: kept in memory, so a restart allows one extra welcome; move to the db if that ever matters
const welcomed = new Map();
/** Replies from the number they messaged, at most once a day per person, so repeated joins don't spam them. */
async function sendWelcome(sessionId, chatId, phone) {
  const w = joinWelcome();
  if (!w.on || !w.text.trim()) return;
  if (!sessionId) return logEvent(null, 'warn', `Welcome reply to ${phone} not sent: OpenWA did not say which number got the message`);
  const now = Date.now();
  if (now - (welcomed.get(phone) ?? 0) < 86_400_000) return;
  welcomed.set(phone, now);
  try {
    await openwa.sendText(String(sessionId), chatId, w.text, `welcome-${phone}-${new Date().toISOString().slice(0, 10)}`);
    logEvent(null, 'info', `Welcome reply sent to ${phone}`);
  } catch (e) {
    welcomed.delete(phone);
    logEvent(null, 'warn', `Welcome reply to ${phone} failed: ${e.message}`);
  }
}

/** True if a campaign message reached this phone. Private chats on the same number stay out of Sadaa. */
const wasMessaged = (phone) => !!db.prepare("SELECT 1 FROM recipients WHERE phone = ? AND status = 'sent' LIMIT 1").get(phone);

/** Owner-facing text for a failed AI call; the raw error goes to the server log. */
function aiFailure(e) {
  if (e instanceof AiNeedsHuman) return e.message;
  console.error('AI call failed:', e.message);
  if (e.status === 401 || e.status === 403) return `${aiName()} refused the key (error ${e.status}). Check it in Settings → AI`;
  if (e.status === 404) return `${aiName()} does not know the model "${aiConfig().model}" (error 404). Check it in Settings → AI`;
  return `AI unavailable (${e.status ? `error ${e.status}` : 'no connection'}). Try again later`;
}

/** Ask AI what a reply means. Clear opt-outs, complaints and wrong numbers are opted out (undoable); unclear ones wait for a person. */
async function sortReply(id) {
  const r = db.prepare("SELECT * FROM replies WHERE id = ? AND status = 'pending'").get(id);
  if (!r) return;
  try {
    const out = await classifyReply(r.text);
    const stop = STOP_LABELS.has(out.label);
    const auto = stop && out.confidence === 'high';
    tx(() => {
      const added = auto ? addOptout(r.phone, `AI: ${out.label.replace('_', ' ')}`) : 0;
      db.prepare('UPDATE replies SET label = ?, confidence = ?, reason = ?, status = ?, opted_out = ? WHERE id = ?')
        .run(out.label, out.confidence, out.reason, stop && !auto ? 'review' : 'done', added, id);
      // a clear "I want it" starts the deal; a stage the owner already set is never changed
      if (out.label === 'interested' && out.confidence === 'high') {
        db.prepare(`INSERT INTO contacts (phone, name, stage) VALUES (?, ?, 'interested')
          ON CONFLICT(phone) DO UPDATE SET stage = 'interested', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE contacts.stage = ''`).run(r.phone, r.name);
      }
    });
    logEvent(null, 'info', `AI sorted a reply from ${r.phone} as ${out.label} (${out.confidence})${auto ? ', added to opt-outs' : ''}`);
  } catch (e) {
    const reason = aiFailure(e);
    db.prepare("UPDATE replies SET status = 'review', reason = ? WHERE id = ?").run(reason.slice(0, 300), id);
    logEvent(null, 'warn', `Reply from ${r.phone} needs a person: ${reason}`);
  }
}

// ---------- auth ----------

app.use(cookieParser(config.sessionSecret));

const failures = new Map(); // ip -> { count, first }
const LOCK_MS = 10 * 60 * 1000;

app.post('/api/login', smallJson, (req, res) => {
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
app.use('/api', bigJson);

app.post('/api/logout', (req, res) => {
  res.clearCookie('wa_auth', { httpOnly: true, sameSite: 'lax', secure: req.secure });
  res.json({ ok: true });
});

// ---------- Settings → AI ----------

const AI_SETTINGS = ['AI_PROVIDER', 'AI_MODEL', ...Object.values(PROVIDERS).map((p) => p.key).filter(Boolean)];
let settingsCache = null;
const savedSettings = () => (settingsCache ??= Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, r.value])));
useSettings(savedSettings);

function aiState() {
  const s = savedSettings();
  const from = (k) => (s[k] ? 'app' : process.env[k] ? 'env' : null);
  const { provider, model } = aiConfig();
  return {
    provider, model, modelFrom: from('AI_MODEL'), problem: aiProblem(),
    providers: Object.entries(PROVIDERS).map(([id, p]) => {
      const key = p.key && (s[p.key] || process.env[p.key] || '');
      return { id, name: p.name, defaultModel: p.model, key: p.key ? { name: p.key, set: !!key, from: from(p.key), last4: key ? key.slice(-4) : '' } : null };
    }),
    chatgpt: chatgptAccount(),
    lastTest: s.AI_LAST_TEST ? JSON.parse(s.AI_LAST_TEST) : null,
    chatgptLogin: chatgptLogin && { listening: !!chatgptLogin.listener, error: chatgptLogin.error },
  };
}

app.get('/api/ai', (req, res) => res.json(aiState()));

app.put('/api/ai', (req, res) => {
  const b = req.body ?? {};
  const set = {};
  if (b.provider !== undefined) {
    if (!PROVIDERS[b.provider]) throw fail(400, 'Unknown AI provider');
    set.AI_PROVIDER = b.provider;
  }
  if (b.model !== undefined) {
    const m = String(b.model).trim();
    if (m.length > 100 || !/^[\w.:/-]*$/.test(m)) throw fail(400, 'A model name has only letters, digits and . - _ : /');
    set.AI_MODEL = m;
  }
  for (const [k, v] of Object.entries(b.keys ?? {})) {
    if (!AI_SETTINGS.includes(k) || k.startsWith('AI_')) throw fail(400, 'Unknown key');
    const key = String(v).trim();
    if (key.length > 500 || /\s/.test(key)) throw fail(400, 'That does not look like an API key');
    set[k] = key;
  }
  tx(() => {
    for (const [k, v] of Object.entries(set)) {
      if (v) db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
      else db.prepare('DELETE FROM settings WHERE key = ?').run(k);
    }
    if (Object.keys(set).length) db.prepare("DELETE FROM settings WHERE key = 'AI_LAST_TEST'").run();
  });
  settingsCache = null; modelCache.clear();
  logEvent(null, 'info', `AI settings changed: ${Object.keys(set).map((k) => (k.endsWith('_KEY') ? `${k} ${set[k] ? 'saved' : 'removed'}` : `${k}=${set[k] || 'default'}`)).join(', ')}`);
  res.json(aiState());
});

/** Sorts one harmless sample reply, so the owner sees the provider answer end to end. */
app.post('/api/ai/test', h(async (req, res) => {
  const t0 = Date.now();
  const { provider, model } = aiConfig();
  let result;
  try {
    const out = await classifyReply('شكرا، هبقى أعدي عليكم بكرة');
    result = { ok: true, label: out.label, reason: out.reason };
  } catch (e) { result = { ok: false, error: aiFailure(e) }; }
  const test = { ...result, provider, model, ms: Date.now() - t0, at: nowIso() };
  db.prepare("INSERT INTO settings (key, value) VALUES ('AI_LAST_TEST', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(test));
  settingsCache = null;
  res.json(aiState());
}));

app.post('/api/ai/chatgpt', (req, res) => {
  try { saveChatgptCredentials(req.body); } catch (e) { throw fail(400, e.message); }
  db.prepare("DELETE FROM settings WHERE key = 'AI_LAST_TEST'").run();
  settingsCache = null;
  logEvent(null, 'info', 'ChatGPT connected');
  res.json(aiState());
});

// Sign in with ChatGPT from Settings → AI. OpenAI only returns to http://127.0.0.1:1455 on the computer running the
// browser. When that is this server, the listener below catches it. Otherwise the owner pastes the address that tab shows.
let chatgptLogin = null; // { attempt, listener, error, timer }

function endChatgptLogin() {
  if (!chatgptLogin) return;
  chatgptLogin.listener?.close();
  clearTimeout(chatgptLogin.timer);
  chatgptLogin = null;
}

async function completeChatgptLogin(params) {
  if (!chatgptLogin) throw fail(409, 'No sign-in is in progress. Press Continue with ChatGPT again');
  try {
    saveChatgptCredentials(await finishLogin(chatgptLogin.attempt, params));
  } catch (e) {
    if (chatgptLogin) chatgptLogin.error = e.message;
    throw fail(400, e.message);
  }
  endChatgptLogin();
  db.prepare("DELETE FROM settings WHERE key = 'AI_LAST_TEST'").run();
  settingsCache = null; modelCache.clear();
  logEvent(null, 'info', 'ChatGPT connected with Sign in with ChatGPT');
}

app.post('/api/ai/chatgpt/login', h(async (req, res) => {
  endChatgptLogin();
  let hostId = savedSettings().CHATGPT_HOST_ID;
  if (!hostId) {
    hostId = `urn:uuid:${crypto.randomUUID()}`; // this server is one agent host; never reuse another machine's id
    db.prepare("INSERT INTO settings (key, value) VALUES ('CHATGPT_HOST_ID', ?)").run(hostId);
    settingsCache = null;
  }
  let started;
  try { started = await startLogin({ saved: chatgptSaved(), hostId }); } catch (e) { throw fail(502, `Could not reach OpenAI sign-in (${e.message})`); }
  const login = { attempt: started.attempt, listener: null, error: '' };
  login.timer = setTimeout(() => { if (chatgptLogin === login) endChatgptLogin(); }, 15 * 60_000);
  chatgptLogin = login;
  const listener = http.createServer(async (q, r) => {
    const url = new URL(q.url, `http://127.0.0.1:${CHATGPT_PORT}`);
    if (url.pathname !== '/auth/callback') return r.writeHead(404).end();
    let msg = 'ChatGPT is connected. You can close this tab and go back to Sadaa.';
    try { await completeChatgptLogin(url.searchParams); } catch (e) { msg = `${e.message}. Go back to Sadaa.`; }
    r.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(msg);
  });
  // busy port or no loopback here (e.g. Docker): fine, the owner pastes the address instead
  login.listener = await new Promise((resolve) => {
    listener.once('error', () => resolve(null));
    listener.listen(CHATGPT_PORT, '127.0.0.1', () => resolve(listener));
  });
  res.json({ url: started.url, listening: !!login.listener });
}));

/** The owner pastes the http://127.0.0.1:1455/auth/callback?... address their browser could not open. */
app.post('/api/ai/chatgpt/login/finish', h(async (req, res) => {
  const raw = String(req.body?.url ?? '').trim();
  let params;
  try { params = new URL(raw).searchParams; } catch { throw fail(400, 'Paste the whole address from that tab, starting with http://127.0.0.1'); }
  if (!params.get('state')) throw fail(400, 'That address has no sign-in answer. Paste the address from the tab that opened after you pressed Allow');
  await completeChatgptLogin(params);
  res.json(aiState());
}));

app.delete('/api/ai/chatgpt/login', (req, res) => { endChatgptLogin(); res.json(aiState()); });

// model lists change rarely; keep each for 10 minutes so switching providers back and forth is instant
const modelCache = new Map();
app.post('/api/ai/models', h(async (req, res) => {
  const provider = String(req.body?.provider ?? '');
  const P = PROVIDERS[provider];
  if (!P) throw fail(400, 'Unknown AI provider');
  const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  if (key.length > 500 || /\s/.test(key)) throw fail(400, 'That does not look like an API key');
  const id = `${provider}:${key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) : 'saved'}`;
  const hit = modelCache.get(id);
  if (hit && Date.now() - hit.at < 10 * 60_000) return res.json({ models: hit.models });
  let models;
  try { models = await listModels(provider, key); } catch (e) {
    if (e instanceof AiNeedsHuman) throw fail(409, e.message);
    if (e.status === 401 || e.status === 403) throw fail(400, `${P.name} refused the key (error ${e.status})`);
    if (!e.status) throw fail(400, e.message);
    console.error('Model list failed:', e.message);
    throw fail(502, `Could not load ${P.name} models (error ${e.status}). Type a model name instead`);
  }
  modelCache.set(id, { at: Date.now(), models });
  res.json({ models });
}));

app.delete('/api/ai/chatgpt', h(async (req, res) => {
  const confirmed = await disconnectChatgpt();
  settingsCache = null; modelCache.clear();
  logEvent(null, 'info', `ChatGPT disconnected${confirmed ? '' : ' (OpenAI did not confirm; disconnect Sadaa in ChatGPT Settings if needed)'}`);
  res.json({ ...aiState(), revoked: confirmed });
}));

app.get('/api/me', (req, res) => res.json({ ok: true, ai: aiEnabled(), aiName: aiName(), tz: config.tz, defaultCountry: config.defaultCountry, warnings: configWarnings() }));

// ---------- today ----------

/** The home screen: counts since local midnight, sends per hour today, and the campaigns that are live. */
app.get('/api/today', (req, res) => {
  const now = Date.now();
  // shortcut: midnight = now minus the local minutes of the day; off by an hour on a DST-change day
  const start = Math.floor(now / 60000) * 60000 - localNow().minutes * 60000;
  const S = new Date(start).toISOString();
  const n = (sql, ...a) => db.prepare(sql).get(...a).n;
  const hours = Array(24).fill(0);
  for (const r of db.prepare(`SELECT CAST((julianday(sent_at) - julianday(?1)) * 24 AS INTEGER) AS h, COUNT(*) AS n
    FROM recipients WHERE status = 'sent' AND sent_at >= ?1 GROUP BY h`).all(S)) if (r.h >= 0 && r.h < 24) hours[r.h] = r.n;
  const replied = db.prepare(`SELECT COUNT(DISTINCT x.phone) AS n FROM recipients x WHERE x.campaign_id = ? AND x.status = 'sent'
    AND EXISTS (SELECT 1 FROM replies r WHERE r.phone = x.phone AND r.direction = 'in' AND r.created_at >= x.sent_at)`);
  res.json({
    sent: hours.reduce((a, b) => a + b, 0),
    // yesterday up to this time of day, so the comparison is fair mid-day
    sentYesterday: n("SELECT COUNT(*) AS n FROM recipients WHERE status = 'sent' AND sent_at >= ? AND sent_at < ?", new Date(start - DAY_MS).toISOString(), new Date(now - DAY_MS).toISOString()),
    replied: n("SELECT COUNT(DISTINCT phone) AS n FROM replies WHERE direction = 'in' AND created_at >= ?", S),
    needs: n(NEEDS_REPLY),
    optedOut: n('SELECT COUNT(*) AS n FROM optouts WHERE created_at >= ?', S),
    notOnWhatsApp: n('SELECT COUNT(*) AS n FROM contacts WHERE on_whatsapp = 0 AND checked_at >= ?', S),
    hours,
    campaigns: db.prepare("SELECT * FROM campaigns WHERE status = 'running' ORDER BY id DESC").all()
      .map((c) => ({ ...present(c), replied: replied.get(c.id).n, quiet: inQuietHours(c.quiet_start, c.quiet_end) })),
  });
});

// ---------- sessions ----------

app.get('/api/sessions', h(async (req, res) => {
  const list = await getSessions(req.query.refresh === '1');
  const rt = getRuntime();
  const since = (days) => new Date(Date.now() - days * DAY_MS).toISOString();
  // per number, last 7 days: of the people it messaged, how many replied or opted out afterwards
  const week = new Map(db.prepare(`SELECT x.session_id AS sid, COUNT(*) AS sent,
      SUM(EXISTS (SELECT 1 FROM replies r WHERE r.phone = x.phone AND r.direction = 'in' AND r.created_at >= x.sent_at)) AS replied,
      SUM(EXISTS (SELECT 1 FROM optouts o WHERE o.phone = x.phone AND o.created_at >= x.sent_at)) AS opted_out
    FROM recipients x WHERE x.status = 'sent' AND x.sent_at >= ? GROUP BY x.session_id`).all(since(7)).map((r) => [r.sid, r]));
  const first = new Map(db.prepare("SELECT session_id AS sid, MIN(sent_at) AS at FROM recipients WHERE status = 'sent' GROUP BY session_id").all().map((r) => [r.sid, r.at]));
  res.json({
    sessions: list.map((s) => ({
      id: s.id, name: s.name ?? s.id, status: s.status, phone: s.phone ?? null, pushName: s.pushName ?? null,
      restriction: s.restriction ?? null, lastError: s.lastError ?? null, sentToday: todayCount(s.id),
      runtime: rt[s.id] ?? { nextAt: null, fails: 0, benchedUntil: null, busy: false },
      week: week.get(s.id) ?? { sent: 0, replied: 0, opted_out: 0 }, firstSentAt: first.get(s.id) ?? null,
      warmup: warmupInfo(s.id),
    })),
    // last 24 hours across all numbers, for the stats above the cards
    day: db.prepare(`SELECT (SELECT COUNT(*) FROM recipients WHERE status = 'sent' AND sent_at >= ?1) AS sent,
      (SELECT COUNT(DISTINCT phone) FROM replies WHERE direction = 'in' AND created_at >= ?1) AS replied,
      (SELECT COUNT(*) FROM optouts WHERE created_at >= ?1) AS opted_out`).get(since(1)),
  });
}));

/** Warm-up of a number plus its ramp limit for today and the next days (null = no ramp), for the send plan. */
function warmupInfo(sid) {
  const w = warmup(sid);
  const caps = Array.from({ length: WARMUP_DAYS }, (_, k) => (w.day && w.day + k <= WARMUP_DAYS ? warmupCap(w.day + k) : null));
  return { day: w.day, cap: Number.isFinite(w.cap) ? w.cap : null, off: w.off, days: WARMUP_DAYS, caps };
}

/** Skip the warm-up for a number that already sends a lot (an established business number), or turn it back on. */
app.post('/api/sessions/:sid/warmup', (req, res) => {
  const sid = str(req.params.sid, 'session id', 200);
  const off = req.body?.off === true;
  db.prepare(`INSERT INTO senders (session_id, warmup_off) VALUES (?, ?)
    ON CONFLICT(session_id) DO UPDATE SET warmup_off = excluded.warmup_off`).run(sid, off ? 1 : 0);
  logEvent(null, 'info', `Warm-up ${off ? 'skipped' : 'turned back on'} for ${sid}`);
  res.json({ warmup: warmupInfo(sid) });
});

/** Add a number: OpenWA session names are 3-50 letters, digits or hyphens, and can't be renamed later. */
app.post('/api/sessions', h(async (req, res) => {
  const name = str(req.body?.name, 'name', 50, { required: true }).trim();
  if (!/^[A-Za-z0-9-]{3,50}$/.test(name)) throw fail(400, 'Use 3 to 50 letters, numbers or hyphens for the name, like sales-4');
  if ((await getSessions(true)).some((s) => s.name === name)) throw fail(409, `You already have a number called ${name}`);
  const s = await openwa.createSession(name);
  // start right away so OpenWA makes a QR code; if this fails the number shows "Start" on the Numbers page
  let started = true;
  try { await openwa.startSession(s.id); } catch (e) { started = false; console.warn(`Start ${s.id}: ${e.message}`); }
  // so STOP replies and the inbox work without a manual OpenWA step; failure just means doing it by hand
  let webhook = false;
  if (config.webhookToken && config.publicUrl) {
    try { await openwa.addWebhook(s.id, `${config.publicUrl}/webhook/openwa/${config.webhookToken}`); webhook = true; } catch (e) { console.warn(`Webhook for ${s.id}: ${e.message}`); }
  }
  await getSessions(true);
  res.json({ session: { id: s.id, name: s.name ?? name }, started, webhook });
}));

app.post('/api/sessions/:sid/start', h(async (req, res) => {
  await openwa.startSession(str(req.params.sid, 'session id', 200));
  await getSessions(true);
  res.json({ ok: true });
}));

/** Link by typing a code on the phone instead of scanning. OpenWA only gives one while the QR is showing. */
app.post('/api/sessions/:sid/pairing-code', h(async (req, res) => {
  const sid = str(req.params.sid, 'session id', 200);
  const phone = normalizePhone(str(req.body?.phone, 'phone', 40, { required: true }));
  if (!phone) throw fail(400, 'That phone number doesn\'t look right. Include the country code if it isn\'t local');
  try {
    const r = await openwa.pairingCode(sid, phone);
    res.json({ code: r?.pairingCode, phone });
  } catch (e) {
    if (e.status === 409) throw fail(409, 'OpenWA isn\'t ready for a code yet, or this phone is already linked to another number here. Wait a few seconds and try again');
    throw e;
  }
}));

/** QR code for a number waiting to be linked. */
app.get('/api/sessions/:sid/qr', h(async (req, res) => {
  const sid = str(req.params.sid, 'session id', 200);
  let r;
  try { r = await openwa.getQr(sid); } catch (e) {
    if (e.status === 400) throw fail(409, 'The QR code isn\'t ready yet. OpenWA is still starting this number');
    throw e;
  }
  // OpenWA docs: { qrCode: 'data:image/png;base64,…' }; raw QR text is still drawn here in case an engine sends that
  const v = [r?.qr, r?.qrCode, r?.data, typeof r === 'string' ? r : null].find((x) => typeof x === 'string' && x);
  if (!v) throw fail(404, 'No QR code right now. The number may already be linked, or OpenWA is still starting it');
  if (v.startsWith('data:image/')) return res.json({ img: v });
  const qr = qrcode(0, 'L');
  qr.addData(v);
  qr.make();
  res.json({ svg: qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true }) });
}));

/** Campaigns that still send from this number, so the owner knows what removing it changes. */
function campaignsUsing(sid) {
  return db.prepare("SELECT id, name, status, session_ids FROM campaigns WHERE status IN ('draft', 'running', 'paused') ORDER BY id").all()
    .map((c) => ({ ...c, ids: JSON.parse(c.session_ids || '[]') }))
    .filter((c) => c.ids.includes(sid))
    .map((c) => ({ id: c.id, name: c.name, status: c.status, others: c.ids.length - 1 }));
}

app.get('/api/sessions/:sid/usage', (req, res) => res.json({ campaigns: campaignsUsing(str(req.params.sid, 'session id', 200)) }));

/**
 * Removes a number: unlinks it from the phone, deletes it in OpenWA, and takes it out of campaigns.
 * A running campaign left with no number is paused, so it never waits silently.
 */
app.delete('/api/sessions/:sid', h(async (req, res) => {
  const sid = str(req.params.sid, 'session id', 200);
  if (!(await getSessions(true)).some((s) => s.id === sid)) throw fail(404, 'That number is not in OpenWA any more');
  let unlinked = true;
  try { await openwa.logoutSession(sid); } catch (e) {
    // 400 not started / 409 nothing linked: nothing to unlink. Anything else: still delete, but say so.
    if (![400, 409].includes(e.status)) { unlinked = false; console.warn(`Logout ${sid}: ${e.message}`); }
  }
  try { await openwa.deleteSession(sid); } catch (e) {
    if (e.status !== 404) throw fail(502, `OpenWA did not delete the number (${e.message}). Try again`);
  }
  const affected = campaignsUsing(sid);
  const paused = [];
  tx(() => {
    for (const c of affected) {
      const ids = JSON.parse(db.prepare('SELECT session_ids FROM campaigns WHERE id = ?').get(c.id).session_ids).filter((x) => x !== sid);
      db.prepare('UPDATE campaigns SET session_ids = ? WHERE id = ?').run(JSON.stringify(ids), c.id);
      if (!ids.length && c.status === 'running') {
        db.prepare("UPDATE campaigns SET status = 'paused' WHERE id = ?").run(c.id);
        paused.push(c.name);
        logEvent(c.id, 'warn', 'Paused: its only number was removed. Pick another number to continue');
      } else logEvent(c.id, 'info', 'A number was removed from this campaign');
    }
  });
  logEvent(null, 'info', `Number ${sid} removed${unlinked ? '' : ' (OpenWA could not confirm it was unlinked from the phone)'}`);
  await getSessions(true);
  res.json({ ok: true, unlinked, paused });
}));

/**
 * Copies the contacts saved on a linked phone into Sadaa's contact book. Only real phone numbers
 * (`@c.us`) the owner saved and has not blocked; WhatsApp's hidden `@lid` ids carry no number.
 * They did not ask for campaigns, so consent stays empty.
 */
app.post('/api/sessions/:sid/import-contacts', h(async (req, res) => {
  const sid = str(req.params.sid, 'session id', 200);
  const s = (await getSessions(true)).find((x) => x.id === sid);
  if (!s) throw fail(404, 'That number is not in OpenWA any more');
  if (s.status !== 'ready') throw fail(409, 'Link this number first, then import its contacts');
  const found = [];
  for (let offset = 0; offset < 50_000; offset += 1000) {
    let page;
    try { page = await openwa.listContacts(sid, offset); } catch (e) { throw fail(502, `OpenWA could not read the phone's contacts (${e.message}). Try again`); }
    if (!Array.isArray(page)) throw fail(502, 'OpenWA sent contacts in a shape Sadaa does not know');
    found.push(...page);
    if (page.length < 1000) break;
  }
  const source = `Phone: ${s.name || sid}`.slice(0, 200);
  const save = db.prepare(`INSERT INTO contacts (phone, name, source) VALUES (?, ?, ?)
    ON CONFLICT(phone) DO UPDATE SET name = CASE WHEN contacts.name = '' THEN excluded.name ELSE contacts.name END,
    source = CASE WHEN contacts.source = '' THEN excluded.source ELSE contacts.source END,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`);
  const had = db.prepare('SELECT 1 FROM contacts WHERE phone = ?');
  const r = { found: found.length, added: 0, already: 0, skipped: 0 };
  const seen = new Set();
  tx(() => {
    for (const c of found) {
      const phone = savedContactPhone(c);
      if (!phone || seen.has(phone)) { r.skipped++; continue; }
      seen.add(phone);
      if (had.get(phone)) r.already++; else r.added++;
      save.run(phone, String(c.name || c.pushName || '').trim().slice(0, 200), source);
    }
  });
  logEvent(null, 'info', `Imported ${r.added} contacts from ${s.name || sid} (${r.already} already in Sadaa, ${r.skipped} skipped)`);
  res.json(r);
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
const MAX_VERSIONS = 5; // message versions and attachments, each

app.put('/api/campaigns/:id', (req, res) => {
  const c = req.campaign;
  requireEditable(c);
  const b = req.body || {};
  const v = { ...c };
  if ('name' in b) v.name = str(b.name, 'name', 200).trim() || 'Untitled';
  if ('message' in b) v.message = str(b.message, 'message', 20000);
  if ('alt_messages' in b) {
    if (!Array.isArray(b.alt_messages) || b.alt_messages.length > MAX_VERSIONS - 1) throw fail(400, `Up to ${MAX_VERSIONS} versions of the message`);
    v.alt_messages = JSON.stringify(b.alt_messages.map((m) => str(m, 'message version', 20000)).filter((m) => m.trim()));
  }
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
  if ('skip_recent_days' in b) v.skip_recent_days = int(b.skip_recent_days, 'skip_recent_days', 0, 90);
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
  db.prepare(`UPDATE campaigns SET name = ?, message = ?, alt_messages = ?, session_ids = ?, min_delay = ?, max_delay = ?, daily_cap = ?,
    batch_size = ?, batch_pause = ?, quiet_start = ?, quiet_end = ?, check_numbers = ?, scheduled_at = ?, skip_recent_days = ? WHERE id = ?`)
    .run(v.name, v.message, v.alt_messages, v.session_ids, v.min_delay, v.max_delay, v.daily_cap, v.batch_size, v.batch_pause,
      v.quiet_start, v.quiet_end, v.check_numbers, v.scheduled_at, v.skip_recent_days, c.id);
  res.json({ campaign: fresh(c.id) });
});

/** Follow-up settings can change in any state but cancelled, so one can be added after the first send is done. */
app.put('/api/campaigns/:id/followup', (req, res) => {
  const c = req.campaign;
  if (c.status === 'cancelled') throw fail(409, 'Campaign is cancelled');
  const b = req.body || {};
  const on = b.on === true;
  const text = str(b.text, 'text', 20000).trim();
  const days = int(b.days, 'days', 1, 30);
  const ifRead = b.if_read === true;
  if (on && !text) throw fail(400, 'Write the follow-up message first');
  if (on && !/\bstop\b|إلغاء|الغاء|ستوب|وقف/i.test(text)) throw fail(400, 'Add a line on how to stop, like "Reply STOP to stop these messages"');
  db.prepare('UPDATE campaigns SET followup_on = ?, followup_text = ?, followup_days = ?, followup_if_read = ? WHERE id = ?')
    .run(on ? 1 : 0, text, days, ifRead ? 1 : 0, c.id);
  logEvent(c.id, 'info', on ? `Follow-up on: ${days} day${days === 1 ? '' : 's'} after the first message${ifRead ? ', only to people who read it' : ''}` : 'Follow-up off');
  res.json({ campaign: fresh(c.id) });
});

// Check every pending number for WhatsApp before starting; the worker paces it like sending
app.post('/api/campaigns/:id/check', (req, res) => {
  const c = req.campaign;
  const on = req.body?.on !== false;
  if (on) {
    if (c.status === 'running') throw fail(409, 'Running campaigns already check each number before sending');
    if (['completed', 'cancelled'].includes(c.status)) throw fail(409, `Campaign is ${c.status}`);
    if (!parseJson(c.session_ids, []).length) throw fail(400, 'Pick at least one number to check from on the Sending tab');
  }
  db.prepare('UPDATE campaigns SET checking = ? WHERE id = ?').run(on ? 1 : 0, c.id);
  logEvent(c.id, 'info', on ? 'Checking numbers for WhatsApp' : 'Number check stopped');
  res.json({ campaign: fresh(c.id) });
});

/** Rule checks, then (if AI is on) a recipient's-eye review. Never edits the message. */
app.post('/api/campaigns/:id/review', h(async (req, res) => {
  const c = req.campaign;
  const versions = messageList(c);
  const checks = messageChecks(versions, { columns: columnsOf(c.id), hasMedia: Boolean(c.media_path) });
  let ai = null, aiError = '';
  if (aiEnabled() && versions.some((v) => v.trim())) {
    const consent = db.prepare(`SELECT k.consent, COUNT(*) AS n FROM recipients r JOIN contacts k ON k.phone = r.phone
      WHERE r.campaign_id = ? AND k.consent != '' GROUP BY k.consent ORDER BY n DESC LIMIT 3`).all(c.id)
      .map((x) => `${x.consent} (${x.n} people)`).join(', ');
    try { ai = await reviewMessage(versions, { consent, attachments: mediaList(c).map((m) => m.type) }); }
    catch (e) { aiError = aiFailure(e); }
  }
  // a failed AI call doesn't count as reviewed, so Start keeps warning
  const hash = aiError ? null : versionsHash(c);
  db.prepare('UPDATE campaigns SET review = ?, review_hash = ? WHERE id = ?').run(JSON.stringify({ at: nowIso(), checks, ai, aiError }), hash, c.id);
  logEvent(c.id, aiError ? 'warn' : 'info', `Message reviewed: ${checks.length} rule note(s)${ai ? `. AI: ${ai.summary}` : aiError ? `. ${aiError}` : ''}`);
  res.json({ campaign: fresh(c.id) });
}));

app.post('/api/campaigns/:id/start', (req, res) => {
  const c = req.campaign;
  if (c.status === 'running') throw fail(409, 'Campaign is already running');
  if (!c.message.trim() && !c.media_path) throw fail(400, 'Add a message or an attachment first');
  if (!c.media_path && messageList(c).some((m) => !m.trim())) throw fail(400, 'One version of the message is empty');
  if (!parseJson(c.session_ids, []).length) throw fail(400, 'Select at least one session');
  const { pending, excluded } = tx(() => {
    // take out opted-out people and people another campaign messaged lately with no reply, so the count is honest up front
    const optedOut = db.prepare(`UPDATE recipients SET status = 'opted_out' WHERE campaign_id = ? AND status = 'pending'
      AND phone IN (SELECT phone FROM optouts)`).run(c.id).changes;
    let recent = 0;
    if (c.skip_recent_days > 0) {
      const skip = db.prepare("UPDATE recipients SET status = 'skipped', error = ? WHERE id = ?");
      for (const r of db.prepare("SELECT id, phone FROM recipients WHERE campaign_id = ? AND status = 'pending'").all(c.id)) {
        const hit = recentlyMessaged(r.phone, c.id, c.skip_recent_days);
        if (hit) { skip.run(recentNote(hit), r.id); recent++; }
      }
    }
    const n = db.prepare("SELECT COUNT(*) AS n FROM recipients WHERE campaign_id = ? AND status = 'pending'").get(c.id).n;
    // throwing rolls the exclusions back, so changing the setting and starting again still works
    if (!n && recent) throw fail(400, `No one left to message: ${[optedOut && `${optedOut} opted out`, `${recent} messaged by another campaign in the last ${c.skip_recent_days} days with no reply`].filter(Boolean).join(', ')}. To message them anyway, set "Skip people messaged in the last" to 0 days`);
    if (!n) throw fail(400, 'No pending recipients');
    // after an auto-pause the rules start a fresh window, so resuming isn't paused again by the same sends
    db.prepare(`UPDATE campaigns SET status = 'running', checking = 0, started_at = COALESCE(started_at, ?1), paused_until = NULL, finished_at = NULL,
      guard_since = CASE WHEN pause_reason IS NOT NULL THEN ?1 ELSE guard_since END, pause_reason = NULL WHERE id = ?2`).run(nowIso(), c.id);
    return { pending: n, excluded: { optedOut, recent } };
  });
  const ex = [excluded.recent && `${excluded.recent} messaged recently by another campaign`, excluded.optedOut && `${excluded.optedOut} opted out`].filter(Boolean);
  logEvent(c.id, 'info', `Campaign ${c.pause_reason ? 'resumed after an automatic pause' : 'started'} (${pending} pending${ex.length ? `; skipped ${ex.join(', ')}` : ''})`);
  res.json({ campaign: fresh(c.id), excluded });
});

app.post('/api/campaigns/:id/pause', (req, res) => {
  const c = req.campaign;
  if (c.status !== 'running') throw fail(409, 'Campaign is not running');
  db.prepare("UPDATE campaigns SET status = 'paused' WHERE id = ?").run(c.id);
  for (const m of mediaList(c)) clearMediaCache(m.path); // a paused video shouldn't hold ~1.3x its size in RAM; resuming reads it again
  logEvent(c.id, 'info', 'Campaign paused');
  res.json({ campaign: fresh(c.id) });
});

app.post('/api/campaigns/:id/cancel', (req, res) => {
  const c = req.campaign;
  if (c.status === 'cancelled' || c.status === 'completed') throw fail(409, `Campaign is already ${c.status}`);
  db.prepare("UPDATE campaigns SET status = 'cancelled', finished_at = ? WHERE id = ?").run(nowIso(), c.id);
  for (const m of mediaList(c)) clearMediaCache(m.path);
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
  const media = mediaList(c).filter((m) => fs.existsSync(m.path));
  const id = tx(() => {
    const newId = Number(db.prepare(`INSERT INTO campaigns (name, message, alt_messages, session_ids, min_delay, max_delay, daily_cap, batch_size,
      batch_pause, quiet_start, quiet_end, check_numbers, skip_recent_days, followup_on, followup_text, followup_days, followup_if_read)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(`${c.name} (copy)`.slice(0, 200), c.message, c.alt_messages, c.session_ids, c.min_delay, c.max_delay, c.daily_cap, c.batch_size,
        c.batch_pause, c.quiet_start, c.quiet_end, c.check_numbers, c.skip_recent_days, c.followup_on, c.followup_text, c.followup_days, c.followup_if_read).lastInsertRowid);
    const [main, ...alts] = media.map((m) => {
      const dest = mediaPath(newId, m.path);
      fs.copyFileSync(m.path, dest);
      return { ...m, path: dest };
    });
    if (main) {
      db.prepare('UPDATE campaigns SET media_path = ?, media_mime = ?, media_name = ?, media_type = ?, alt_media = ? WHERE id = ?')
        .run(main.path, main.mime, main.name, main.type, JSON.stringify(alts), newId);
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
  for (const m of mediaList(c)) removeFile(m.path);
  res.json({ ok: true });
});

// ---------- recipients ----------

// ?preview=1 reads the list and reports what would happen without saving anything, so the country can be fixed first
app.post('/api/campaigns/:id/recipients', upload.single('file'), h(async (req, res) => {
  const c = req.campaign;
  const dry = req.query.preview === '1';
  // optional override for numbers with no country code; otherwise guessed from the list itself
  const forced = String(req.body?.country ?? '').trim().toUpperCase();
  if (forced && !isSupportedCountry(forced)) throw fail(400, 'Unknown country');
  let parsed;
  if (req.file) parsed = await parseUpload(req.file);
  else if (typeof req.body?.text === 'string' && req.body.text.trim()) parsed = parsePasted(req.body.text);
  else if (req.body?.contacts && typeof req.body.contacts === 'object') parsed = fromContacts(req.body.contacts);
  else throw fail(400, 'Upload a file or paste numbers');

  const country = forced || likelyCountry(parsed.entries.map((e) => e.raw));
  const result = { preview: dry, rows: parsed.entries.length, added: 0, duplicates: 0, invalid: 0, optedOut: 0, columns: parsed.columns, countries: [],
    assumed: { country, callingCode: getCountryCallingCode(country), count: 0, example: '' },
    file: req.file?.originalname || null, phoneColumn: parsed.phoneColumn ?? null, columnLetters: parsed.columnLetters ?? null,
    invalidRows: [], samples: [] };
  const exists = db.prepare('SELECT 1 FROM recipients WHERE campaign_id = ? AND phone = ?');
  const seen = new Set();
  const byCountry = new Map();
  const isOptedOut = db.prepare('SELECT 1 FROM optouts WHERE phone = ?');
  const source = String(req.file?.originalname || (parsed.fromContacts ? 'contacts' : 'pasted')).slice(0, 200);
  // keep everyone in the contact book; newer columns win, an existing name is only replaced by a non-empty one
  const saveContact = db.prepare(`INSERT INTO contacts (phone, name, vars, source) VALUES (?, ?, ?, ?)
    ON CONFLICT(phone) DO UPDATE SET vars = json_patch(contacts.vars, excluded.vars),
    name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE contacts.name END,
    source = CASE WHEN contacts.source = '' THEN excluded.source ELSE contacts.source END,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`);
  const insert = db.prepare('INSERT OR IGNORE INTO recipients (campaign_id, phone, vars, status, error) VALUES (?, ?, ?, ?, ?)');
  // a recent check already said this number has no WhatsApp: skip it now instead of at send time
  const knownNo = db.prepare('SELECT 1 FROM contacts WHERE phone = ? AND on_whatsapp = 0 AND checked_at >= ?');
  const since = freshSince();
  tx(() => {
    for (const e of parsed.entries) {
      const p = parsePhone(e.raw, country);
      if (!p) {
        result.invalid++;
        if (result.invalidRows.length < 500) result.invalidRows.push({ row: e.row, raw: String(e.raw ?? '').slice(0, 60), why: whyInvalid(e.raw, country) });
        continue;
      }
      const { phone } = p;
      if (result.samples.length < 3) result.samples.push({ raw: String(e.raw).slice(0, 40), phone, callingCode: p.country ? getCountryCallingCode(p.country) : '', assumed: p.assumed, vars: e.vars });
      if (p.assumed && !result.assumed.example) result.assumed.example = String(e.raw).trim().slice(0, 30);
      const opted = !!isOptedOut.get(phone);
      const noWa = !opted && !!knownNo.get(phone, since);
      const status = opted ? 'opted_out' : noWa ? 'invalid' : 'pending';
      const dup = dry ? seen.has(phone) || !!exists.get(c.id, phone) : false;
      seen.add(phone);
      if (!dry) {
        const nameKey = Object.keys(e.vars).find((k) => NAME_KEYS.test(k.trim()));
        saveContact.run(phone, String(nameKey ? e.vars[nameKey] : '').trim().slice(0, 200), JSON.stringify(e.vars), source);
      }
      if (dup || (!dry && !insert.run(c.id, phone, JSON.stringify(e.vars), status, noWa ? 'Not on WhatsApp' : null).changes)) result.duplicates++;
      else if (opted) result.optedOut++;
      else if (noWa) result.notOnWhatsapp = (result.notOnWhatsapp || 0) + 1;
      else {
        result.added++;
        if (p.assumed) result.assumed.count++;
        const c = p.country || '??';
        byCountry.set(c, (byCountry.get(c) || 0) + 1);
      }
    }
  });
  result.countries = [...byCountry].sort((a, b) => b[1] - a[1])
    .map(([c, count]) => ({ country: c, callingCode: c === '??' ? '' : getCountryCallingCode(c), count }));
  if (dry) return res.json(result);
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
  const lines = [['phone', 'status', 'session_id', 'message_id', 'error', 'attempts', 'sent_at', 'delivered_at', 'read_at', ...cols].map(esc).join(',')];
  for (const r of db.prepare('SELECT * FROM recipients WHERE campaign_id = ? ORDER BY id').iterate(c.id)) {
    const vars = parseJson(r.vars, {});
    lines.push([r.phone, r.status, r.session_id, r.message_id, r.error, r.attempts, r.sent_at, r.delivered_at, r.read_at, ...cols.map((k) => vars[k])].map(esc).join(','));
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.attachment(`campaign-${c.id}.csv`);
  res.send(`﻿${lines.join('\r\n')}\r\n`);
});

// ---------- media ----------

// editable is checked before the upload so a refused request never writes a file
app.post('/api/campaigns/:id/media', (req, res, next) => { requireEditable(req.campaign); next(); }, mediaUpload.single('file'), h(async (req, res) => {
  const c = req.campaign;
  if (!req.file) throw fail(400, 'No file uploaded');
  const mime = req.file.mimetype || 'application/octet-stream';
  const asDocument = req.body?.asDocument === '1' || req.body?.asDocument === 'true';
  const add = req.body?.add === '1' && !!c.media_path;
  const dest = req.file.path;
  if (add && mediaList(c).length >= MAX_VERSIONS) { removeFile(dest); throw fail(400, `Up to ${MAX_VERSIONS} attachments`); }
  const m = { path: dest, mime, name: (req.file.originalname || path.basename(dest)).slice(0, 200), type: asDocument ? 'document' : mediaTypeFromMime(mime) };
  if (add) {
    db.prepare('UPDATE campaigns SET alt_media = ? WHERE id = ?').run(JSON.stringify([...parseJson(c.alt_media, []), m]), c.id);
  } else {
    db.prepare('UPDATE campaigns SET media_path = ?, media_mime = ?, media_name = ?, media_type = ? WHERE id = ?').run(m.path, m.mime, m.name, m.type, c.id);
    if (c.media_path && c.media_path !== dest) removeFile(c.media_path);
  }
  res.json({ campaign: fresh(c.id) });
}));

app.delete('/api/campaigns/:id/media', (req, res) => {
  const c = req.campaign;
  requireEditable(c);
  const list = mediaList(c);
  const i = req.query.i ? int(req.query.i, 'i', 0, list.length - 1) : 0;
  if (!list[i]) throw fail(404, 'No attachment');
  const rest = list.filter((_, k) => k !== i);
  // the next attachment moves up when the main one is removed
  const [main, ...alts] = rest;
  db.prepare('UPDATE campaigns SET media_path = ?, media_mime = ?, media_name = ?, media_type = ?, alt_media = ? WHERE id = ?')
    .run(main?.path ?? null, main?.mime ?? null, main?.name ?? null, main?.type ?? null, JSON.stringify(alts), c.id);
  removeFile(list[i].path);
  res.json({ campaign: fresh(c.id) });
});

app.get('/api/campaigns/:id/media', (req, res, next) => {
  const c = req.campaign;
  const m = mediaList(c)[Number.parseInt(req.query.i, 10) || 0];
  if (!m) throw fail(404, 'No attachment');
  res.type(m.mime || 'application/octet-stream');
  res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(m.name || 'file')}`);
  res.sendFile(path.resolve(m.path), (err) => { if (err && !res.headersSent) next(fail(404, 'Attachment file missing')); });
});

// ---------- preview & test ----------

app.post('/api/preview', (req, res) => {
  const message = str(req.body?.message, 'message', 20000);
  const alts = Array.isArray(req.body?.alts) ? req.body.alts.slice(0, MAX_VERSIONS - 1).map((m) => str(m, 'message version', 20000)).filter((m) => m.trim()) : [];
  const versions = [message, ...alts];
  const nMedia = Math.max(0, Math.min(MAX_VERSIONS, Number.parseInt(req.body?.media, 10) || 0));
  let rows = [];
  if (req.body?.campaignId !== undefined && req.body.campaignId !== null && req.body.campaignId !== '') {
    const id = int(req.body.campaignId, 'campaignId', 1, Number.MAX_SAFE_INTEGER);
    rows = db.prepare('SELECT vars FROM recipients WHERE campaign_id = ? ORDER BY RANDOM() LIMIT 3').all(id).map((r) => parseJson(r.vars, {}));
  }
  // enough samples to show every version and every attachment at least once
  const n = Math.max(3, versions.length, nMedia);
  res.json({
    previews: Array.from({ length: n }, (_, i) => renderMessage(versions[i % versions.length], rows.length ? rows[i % rows.length] : {})),
    versions: Array.from({ length: n }, (_, i) => i % versions.length),
    media: Array.from({ length: n }, (_, i) => (nMedia ? i % nMedia : -1)),
  });
});

app.post('/api/campaigns/:id/test', h(async (req, res) => {
  const c = req.campaign;
  const phone = normalizePhone(str(req.body?.phone, 'phone', 40, { required: true }));
  if (!phone) throw fail(400, 'Invalid phone number');
  if (!c.message.trim() && !c.media_path) throw fail(400, 'Add a message or an attachment first');
  if (db.prepare('SELECT 1 FROM optouts WHERE phone = ?').get(phone)) throw fail(409, 'This number has opted out, so Sadaa won\'t message it');
  // same rules as campaign sending: pacing, daily limit, benched and restricted numbers
  const { sid, error } = await reserveSession(parseJson(c.session_ids, []), c.daily_cap);
  if (!sid) throw fail(409, error);
  let sent = false;
  try {
    let chatId = `${phone}@c.us`;
    try {
      const r = await openwa.checkNumber(sid, phone);
      if (r && !r.exists) throw fail(400, 'This number is not on WhatsApp');
      if (typeof r?.whatsappId === 'string' && r.whatsappId.endsWith('@c.us')) chatId = r.whatsappId;
    } catch (e) { if (e.status === 400) throw e; /* a failed lookup doesn't block the test */ }
    const v = pickVariant(c, crypto.randomInt(1e9));
    const text = renderMessage(v.message, {});
    const media = await loadMedia(c, v.mediaIndex);
    const key = `wac-test-${crypto.randomUUID()}`;
    const r = media
      ? await openwa.sendMedia(sid, media.type, { chatId, base64: media.base64, mimetype: media.mimetype, filename: media.filename, caption: text }, key)
      : await openwa.sendText(sid, chatId, text, key);
    sent = true;
    tx(() => countSend(sid));
    logEvent(c.id, 'info', `Test message sent to ${phone} via ${sid}`);
    res.json({ ok: true, messageId: r?.messageId ?? r?.id ?? null, text });
  } finally {
    releaseSession(sid, sent ? Math.max(5, c.min_delay) * 1000 : 5000);
  }
}));

// ---------- opt-outs ----------

app.get('/api/optouts', (req, res) => {
  res.json({
    optouts: db.prepare(`SELECT o.phone, o.reason, o.created_at, k.name FROM optouts o
      LEFT JOIN contacts k ON k.phone = o.phone ORDER BY o.created_at DESC`).all(),
    unmapped: db.prepare('SELECT id, sender, intent, text, name, created_at FROM unmapped_replies ORDER BY id DESC LIMIT 200').all(),
    replies: db.prepare("SELECT id, phone, name, text, label, confidence, reason, status, opted_out, created_at FROM replies WHERE status IN ('pending', 'done', 'review') ORDER BY id DESC LIMIT 200").all(),
  });
});

/** A person's decision on an AI-sorted reply: optout · undo (remove the opt-out AI added) · dismiss · retry. */
app.post('/api/replies/:rid', h(async (req, res) => {
  const r = db.prepare('SELECT * FROM replies WHERE id = ?').get(int(req.params.rid, 'id', 1));
  if (!r) throw fail(404, 'Reply not found');
  const action = String(req.body?.action ?? '');
  if (action === 'optout') {
    const added = tx(() => addOptout(r.phone, 'Reply, checked by you'));
    db.prepare("UPDATE replies SET status = 'done', opted_out = ? WHERE id = ?").run(added || r.opted_out, r.id);
    logEvent(null, 'info', `Opt-out from a reply, checked by you: ${r.phone}`);
  } else if (action === 'undo') {
    if (!r.opted_out) throw fail(409, 'This reply did not add an opt-out');
    db.prepare('DELETE FROM optouts WHERE phone = ?').run(r.phone);
    db.prepare("UPDATE replies SET status = 'dismissed', opted_out = 0 WHERE id = ?").run(r.id);
    logEvent(null, 'info', `AI opt-out undone: ${r.phone}`);
  } else if (action === 'dismiss') {
    db.prepare("UPDATE replies SET status = 'dismissed' WHERE id = ?").run(r.id);
  } else if (action === 'retry') {
    if (!aiEnabled()) throw fail(409, aiProblem());
    db.prepare("UPDATE replies SET status = 'pending', reason = '' WHERE id = ?").run(r.id);
    await sortReply(r.id);
  } else throw fail(400, 'Unknown action');
  res.json({ reply: db.prepare('SELECT * FROM replies WHERE id = ?').get(r.id) });
}));

// ---------- inbox (P8) ----------

const NEEDS_REPLY = `SELECT COUNT(DISTINCT r.phone) n FROM replies r WHERE r.direction = 'in' AND r.handled = 0
  AND NOT EXISTS (SELECT 1 FROM optouts o WHERE o.phone = r.phone)`;

app.get('/api/inbox/count', (req, res) => res.json({ needs: db.prepare(NEEDS_REPLY).get().n }));

/** One row per person who replied, newest first. The page filters and searches these itself. */
app.get('/api/inbox', (req, res) => {
  // shortcut: newest 500 conversations only; add paging when a shop has more
  const rows = db.prepare(`
    SELECT r.phone, r.text, r.direction, r.created_at,
      (SELECT label FROM replies i WHERE i.phone = r.phone AND i.direction = 'in' ORDER BY i.id DESC LIMIT 1) AS label,
      (SELECT COUNT(*) FROM replies i WHERE i.phone = r.phone AND i.direction = 'in' AND i.handled = 0) AS unhandled,
      COALESCE(NULLIF(k.name, ''), (SELECT name FROM replies i WHERE i.phone = r.phone AND i.name != '' ORDER BY i.id DESC LIMIT 1), '') AS name,
      o.phone IS NOT NULL AS opted_out,
      (SELECT c.name FROM recipients x JOIN campaigns c ON c.id = x.campaign_id WHERE x.phone = r.phone AND x.status = 'sent' ORDER BY x.sent_at DESC LIMIT 1) AS campaign
    FROM replies r JOIN (SELECT phone, MAX(id) id FROM replies GROUP BY phone) last ON last.id = r.id
    LEFT JOIN contacts k ON k.phone = r.phone LEFT JOIN optouts o ON o.phone = r.phone
    ORDER BY r.id DESC LIMIT 500`).all();
  res.json({ conversations: rows.map((c) => ({ ...c, opted_out: !!c.opted_out, needs: c.unhandled > 0 && !c.opted_out })) });
});

function conversation(phone) {
  const sent = db.prepare(`SELECT x.id, x.text, x.sent_at AS at, x.session_id, x.vars, x.followup_status, x.followup_at, x.followup_text,
      c.name AS campaign, c.message, c.media_path
    FROM recipients x JOIN campaigns c ON c.id = x.campaign_id WHERE x.phone = ? AND x.status = 'sent' ORDER BY x.sent_at`).all(phone);
  const replies = db.prepare('SELECT id, direction, name, text, label, confidence, reason, opted_out, session_id, created_at AS at FROM replies WHERE phone = ? ORDER BY id').all(phone);
  if (!sent.length && !replies.length) throw fail(404, 'No conversation with this number');
  const contact = db.prepare('SELECT name, source, consent, vars, wa_id, stage, tags FROM contacts WHERE phone = ?').get(phone);
  const optout = db.prepare('SELECT reason, created_at FROM optouts WHERE phone = ?').get(phone);
  const last = sent.at(-1);
  const messages = [
    // sends from before the text was stored show the campaign's message as written, with {{fields}} filled in
    ...sent.map((x) => ({ kind: 'campaign', at: x.at, campaign: x.campaign, session_id: x.session_id, media: !!x.media_path,
      text: x.text ?? fillVars(x.message, parseJson(x.vars, {})), exact: x.text !== null })),
    ...sent.filter((x) => x.followup_status === 'sent').map((x) => ({ kind: 'campaign', followup: true, at: x.followup_at, campaign: x.campaign,
      session_id: x.session_id, media: false, text: x.followup_text, exact: true })),
    ...replies.map((r) => ({ kind: r.direction, ...r })),
  ].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return {
    phone,
    name: contact?.name || replies.findLast((r) => r.name)?.name || '',
    vars: { ...parseJson(last?.vars, {}), ...parseJson(contact?.vars, {}) },
    consent: contact?.consent || contact?.source || '',
    stage: contact?.stage ?? '',
    tags: parseJson(contact?.tags, []),
    optout: optout ?? null,
    session_id: last?.session_id ?? null,
    chat_id: typeof contact?.wa_id === 'string' && contact.wa_id.endsWith('@c.us') ? contact.wa_id : `${phone}@c.us`,
    messages,
  };
}

app.get('/api/inbox/:phone', (req, res) => {
  const { chat_id, ...c } = conversation(inboxPhone(req));
  res.json({ conversation: c });
});

/** A reply typed by a person, sent from the number that sent them the campaign. */
app.post('/api/inbox/:phone/send', h(async (req, res) => {
  const c = conversation(inboxPhone(req));
  const text = str(req.body?.text, 'text', 4000, { required: true }).trim();
  if (!text) throw fail(400, 'Write a reply first');
  if (c.optout) throw fail(409, 'This number opted out, so Sadaa won\'t message it. Remove it from opt-outs first if they asked to hear from you again');
  if (!c.session_id) throw fail(409, 'No campaign reached this number, so there is no number to reply from');
  const { sid, error } = await reserveSession([c.session_id], Infinity);
  if (!sid) throw fail(409, `Can't reply from ${c.session_id} right now. ${error}`);
  try {
    await openwa.sendText(sid, c.chat_id, text, `wac-reply-${crypto.randomUUID()}`);
    tx(() => {
      db.prepare("INSERT INTO replies (phone, text, direction, status, session_id, handled) VALUES (?, ?, 'out', 'none', ?, 1)").run(c.phone, text, sid);
      db.prepare("UPDATE replies SET handled = 1 WHERE phone = ? AND direction = 'in'").run(c.phone);
    });
  } finally {
    releaseSession(sid, 5000);
  }
  logEvent(null, 'info', `Reply sent to ${c.phone} from ${sid}`);
  const { chat_id, ...out } = conversation(c.phone);
  res.json({ conversation: out });
}));

/** AI drafts a reply from the owner's business facts; a person edits and sends it. */
app.post('/api/inbox/:phone/draft', h(async (req, res) => {
  const c = conversation(inboxPhone(req));
  if (c.optout) throw fail(409, 'This number opted out, so there is nothing to reply');
  const facts = savedSettings().BUSINESS_FACTS ?? '';
  if (!facts.trim()) throw fail(400, 'Write your business info first in Settings → AI, so the AI has facts to answer from');
  if (!aiEnabled()) throw fail(400, aiProblem());
  const thread = c.messages.filter((m) => m.text).map((m) => ({ from: m.kind === 'in' ? 'customer' : 'business', text: m.text }));
  try {
    res.json(await draftReply(facts, thread));
  } catch (e) {
    throw fail(502, aiFailure(e));
  }
}));

/** AI rewrites the owner's typed reply in the tone they picked; they still press Send. */
app.post('/api/rephrase', h(async (req, res) => {
  const text = str(req.body?.text, 'text', 4000, { required: true }).trim();
  const tone = String(req.body?.tone ?? '');
  if (!text) throw fail(400, 'Write your reply first, then rephrase it');
  if (!TONES[tone]) throw fail(400, 'Pick a tone');
  if (!aiEnabled()) throw fail(400, aiProblem());
  try {
    res.json({ text: await rephrase(text, tone) });
  } catch (e) {
    throw fail(502, aiFailure(e));
  }
}));

// ---------- business facts (for AI drafts) ----------

app.get('/api/business-facts', (req, res) => res.json({ facts: savedSettings().BUSINESS_FACTS ?? '' }));

/** What the business sells, prices, hours, address, delivery: the only facts AI drafts may use. */
app.put('/api/business-facts', (req, res) => {
  const facts = str(req.body?.facts, 'facts', 8000).trim();
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('BUSINESS_FACTS', facts);
  settingsCache = null;
  res.json({ facts });
});

/** done: nothing more to say · optout: stop messaging this number. */
app.post('/api/inbox/:phone', (req, res) => {
  const c = conversation(inboxPhone(req));
  const action = String(req.body?.action ?? '');
  if (action === 'done') db.prepare("UPDATE replies SET handled = 1 WHERE phone = ? AND direction = 'in'").run(c.phone);
  else if (action === 'optout') {
    tx(() => {
      addOptout(c.phone, 'Stopped from the inbox');
      db.prepare("UPDATE replies SET handled = 1 WHERE phone = ? AND direction = 'in'").run(c.phone);
    });
    logEvent(null, 'info', `Opt-out from the inbox: ${c.phone}`);
  } else throw fail(400, 'Unknown action');
  const { chat_id, ...out } = conversation(c.phone);
  res.json({ conversation: out });
});
/** The stored digits from the URL; conversation() 404s on unknown ones. */
function inboxPhone(req) {
  if (!/^\d{8,15}$/.test(req.params.phone)) throw fail(404, 'No conversation with this number');
  return req.params.phone;
}

app.delete('/api/optouts/unmapped/:id', (req, res) => {
  db.prepare('DELETE FROM unmapped_replies WHERE id = ?').run(int(req.params.id, 'id', 1));
  res.json({ ok: true });
});

// ---------- contacts ----------

app.get('/api/contacts', (req, res) => {
  const q = String(req.query.q ?? '').trim().slice(0, 100);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  const f = contactWhere(contactFilter(req.query));
  if (q) { f.where.unshift("(k.phone LIKE ? ESCAPE '\\' OR k.name LIKE ? ESCAPE '\\')"); f.args.unshift(like, like); }
  const where = f.where.length ? `WHERE ${f.where.join(' AND ')}` : '';
  const args = f.args;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM contacts k ${where}`).get(...args).n;
  const contacts = db.prepare(`SELECT k.phone, k.name, k.source, k.consent, k.on_whatsapp, k.checked_at, k.created_at, k.stage, k.tags,
      (SELECT COUNT(*) FROM recipients r WHERE r.phone = k.phone AND r.status = 'sent') AS sent,
      (SELECT MAX(sent_at) FROM recipients r WHERE r.phone = k.phone) AS last_sent,
      EXISTS (SELECT 1 FROM optouts o WHERE o.phone = k.phone) AS opted_out
    FROM contacts k ${where} ORDER BY k.updated_at DESC LIMIT 50 OFFSET ?`).all(...args, (page - 1) * 50)
    .map((k) => ({ ...k, tags: parseJson(k.tags, []) }));
  res.json({ contacts, total, page, pages: Math.max(1, Math.ceil(total / 50)), tags: allTags(), stages: stageCounts() });
});

const allTags = () => db.prepare(`SELECT t.value AS tag, COUNT(*) AS n FROM contacts k, json_each(k.tags) t
  GROUP BY t.value COLLATE NOCASE ORDER BY n DESC, t.value LIMIT 200`).all();
const stageCounts = () => Object.fromEntries(db.prepare("SELECT stage, COUNT(*) AS n FROM contacts WHERE stage != '' GROUP BY stage").all().map((r) => [r.stage, r.n]));

/** Set a contact's deal stage and tags (and optionally name). Creates the contact if it isn't in the book yet. */
app.put('/api/contacts/:phone', (req, res) => {
  const phone = inboxPhone(req);
  const b = req.body || {};
  const cur = db.prepare('SELECT name, stage, tags FROM contacts WHERE phone = ?').get(phone) ?? { name: '', stage: '', tags: '[]' };
  const stage = 'stage' in b ? String(b.stage ?? '') : cur.stage;
  if (stage && !STAGES.includes(stage)) throw fail(400, 'Unknown stage');
  let tags = parseJson(cur.tags, []);
  if ('tags' in b) {
    if (!Array.isArray(b.tags) || b.tags.length > 20) throw fail(400, 'Up to 20 tags');
    const seen = new Set();
    tags = b.tags.map((t) => str(t, 'tag', 40).trim().replace(/\s+/g, ' ')).filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
  }
  const name = 'name' in b ? str(b.name, 'name', 200).trim() : cur.name;
  db.prepare(`INSERT INTO contacts (phone, name, stage, tags) VALUES (?, ?, ?, ?)
    ON CONFLICT(phone) DO UPDATE SET name = excluded.name, stage = excluded.stage, tags = excluded.tags,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(phone, name, stage, JSON.stringify(tags));
  if (stage !== cur.stage) logEvent(null, 'info', `${phone} moved to ${stage || 'no stage'}`);
  res.json({ contact: { phone, name, stage, tags } });
});

/** wa.me link (and QR) customers use to message the shop first with the join word. */
app.get('/api/join-welcome', (req, res) => res.json(joinWelcome()));

app.put('/api/join-welcome', (req, res) => {
  const text = str(req.body?.text, 'text', 1000).trim();
  const on = req.body?.on !== false;
  if (on && !text) throw fail(400, 'Write the reply, or turn it off');
  tx(() => {
    const put = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    put.run('JOIN_WELCOME', text || JOIN_WELCOME_DEFAULT);
    put.run('JOIN_WELCOME_ON', on ? '1' : '0');
  });
  settingsCache = null;
  logEvent(null, 'info', `Join welcome reply ${on ? 'on' : 'off'}`);
  res.json(joinWelcome());
});

app.get('/api/join-link', (req, res) => {
  const phone = normalizePhone(str(req.query.phone, 'phone', 40, { required: true }));
  if (!phone) throw fail(400, 'Not a valid phone number');
  const link = `https://wa.me/${phone}?text=${encodeURIComponent(JOIN_WORD)}`;
  const qr = qrcode(0, 'M');
  qr.addData(link);
  qr.make();
  res.json({ link, word: JOIN_WORD, svg: qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true }) });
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

const server = app.listen(config.port, () => {
  console.log(`Sadaa listening on :${config.port}`);
  for (const w of configWarnings()) console.warn(`Config warning: ${w}`);
  startWorker();
});

// On redeploy Docker sends SIGTERM: stop taking new sends, let the ones in flight finish, then exit.
// The wait covers the longest media send; docker compose's stop_grace_period must be longer.
let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    console.log(`${sig}: finishing sends in progress`);
    stopWorker();
    server.close();
    const idle = await waitIdle(config.sendTimeoutMs * 3 + 10000);
    if (!idle) console.warn('Shutdown: sends still in progress, they will be marked interrupted on next start');
    try { db.close(); } catch { /* already closed */ }
    process.exit(0);
  });
}

export default app;
