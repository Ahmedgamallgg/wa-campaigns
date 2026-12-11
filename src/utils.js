import { parsePhoneNumberFromString, validatePhoneNumberLength } from 'libphonenumber-js/max';
import { config } from './config.js';

/** Resolve spintax {a|b|c}, innermost first, without touching {{var}}. */
export function spin(text, rnd = Math.random) {
  const vars = [];
  // mask {{var}} tokens so their braces are never treated as spintax
  let s = String(text ?? '').replace(/\{\{[^{}]*\}\}/g, (m) => `\u0000${vars.push(m) - 1}\u0000`);
  const re = /\{([^{}]*\|[^{}]*)\}/;
  for (let i = 0; i < 1000; i++) {
    const m = re.exec(s);
    if (!m) break;
    const opts = m[1].split('|');
    s = s.slice(0, m.index) + opts[Math.floor(rnd() * opts.length)] + s.slice(m.index + m[0].length);
  }
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => vars[+i]);
}

/** Replace {{key}} / {{key|fallback}}; keys case-insensitive. */
export function fillVars(text, vars = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(vars || {})) lower[String(k).trim().toLowerCase()] = v;
  return String(text ?? '').replace(/\{\{\s*([^{}|]+?)\s*(?:\|([^{}]*))?\}\}/g, (_, key, fb) => {
    const v = lower[key.toLowerCase()];
    return v !== undefined && v !== null && String(v).trim() !== '' ? String(v) : (fb ?? '');
  });
}

export function renderMessage(text, vars, rnd) {
  return spin(fillVars(text, vars), rnd).replace(/[ \t]+$/gm, '').trim();
}

/**
 * Read a phone number and work out its country from the number itself.
 * Numbers written with + or 00, or that are valid with a country code already in front, keep it.
 * Only numbers with no country code (like 01012345678) get `country` (ISO code, e.g. 'EG').
 * @returns {{ phone: string, country: string|undefined, assumed: boolean } | null}
 */
export function parsePhone(raw, country = config.defaultCountry) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  if (!s) return null;
  // Excel scientific notation, e.g. 2.01012345678E+11
  if (/^\d+(\.\d+)?e\+?\d+$/i.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    s = BigInt(Math.round(n)).toString();
  }
  // Arabic-Indic / Persian digits → ASCII
  s = s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0));
  const plus = s.startsWith('+');
  let d = s.replace(/\D/g, '');
  if (!d || d.length > 17) return null;
  const out = (p, assumed) => ({ phone: p.number.slice(1), country: p.country, assumed });
  if (plus || d.startsWith('00')) {
    // written as international: trust it if the length fits that country (metadata can lag new ranges)
    const p = parsePhoneNumberFromString(`+${plus ? d : d.slice(2)}`);
    return p?.isPossible() ? out(p, false) : null;
  }
  if (!d.startsWith('0')) {
    const p = parsePhoneNumberFromString(`+${d}`);
    if (p?.isValid()) return out(p, false);
  }
  if (country) {
    const p = parsePhoneNumberFromString(d, country);
    if (p?.isValid()) return out(p, true);
  }
  return null;
}

/** International digits without +, or null if the number isn't valid. */
/**
 * Phone number of a contact from OpenWA's contact list, or null when it should not be imported:
 * not saved in the address book, blocked, or a hidden `@lid` id that carries no phone number.
 * @param {{id?: string, isMyContact?: boolean, isBlocked?: boolean}} c
 */
export function savedContactPhone(c) {
  const id = typeof c?.id === 'string' ? c.id : '';
  return c?.isMyContact && !c.isBlocked && id.endsWith('@c.us') ? normalizePhone(`+${id.split('@')[0]}`) : null;
}

export function normalizePhone(raw, country = config.defaultCountry) {
  return parsePhone(raw, country)?.phone ?? null;
}

/**
 * The country to assume for numbers without a country code: the one under which most of those
 * numbers are valid, trying the countries already in the list (most common first), then `fallback`.
 */
export function likelyCountry(raws, fallback = config.defaultCountry) {
  const seen = new Map();
  const local = [];
  for (const r of raws) {
    const c = parsePhone(r, null)?.country;
    if (c) seen.set(c, (seen.get(c) || 0) + 1);
    else local.push(r);
  }
  const candidates = new Set([...[...seen].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([c]) => c), fallback]);
  let best = fallback, n = 0;
  for (const c of candidates) {
    const k = local.reduce((sum, r) => sum + (parsePhone(r, c) ? 1 : 0), 0);
    if (k > n) { best = c; n = k; } // ties keep the earlier (more common) country
  }
  return best;
}

export { isSupportedCountry, getCountryCallingCode } from 'libphonenumber-js/max';

const regionName = (c) => { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(c); } catch { return c; } };

/** Why a phone cell couldn't be read, in words for the person who made the sheet. */
export function whyInvalid(raw, country) {
  const s = String(raw ?? '').trim();
  if (!s) return 'Empty phone cell';
  if (/[A-Za-z\u0621-\u064A]/.test(s)) return 'Text, not a number';
  const d = s.replace(/[٠-٩]/g, (x) => x.charCodeAt(0) - 0x660).replace(/[۰-۹]/g, (x) => x.charCodeAt(0) - 0x6f0).replace(/\D/g, '');
  if (!d) return 'Text, not a number';
  if (/^(\+|00)/.test(s)) return 'Not a valid number for the country code it starts with';
  const len = validatePhoneNumberLength(d, country);
  if (len === 'TOO_SHORT') return `Too short for a phone number in ${regionName(country)}`;
  if (len === 'TOO_LONG') return `Too long for a phone number in ${regionName(country)}`;
  return `Not a valid phone number in ${regionName(country)}, and no country code fits it`;
}

/** Local time parts in config.tz. */
export function localNow(date = new Date(), tz = config.tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, minutes: +p.hour * 60 + +p.minute };
}

const toMin = (hm) => { const m = /^(\d{1,2}):(\d{2})$/.exec(hm || ''); return m ? +m[1] * 60 + +m[2] : null; };

/** True if `date` local time is inside [start, end); handles windows crossing midnight. */
export function inQuietHours(start, end, date = new Date(), tz = config.tz) {
  const s = toMin(start), e = toMin(end);
  if (s === null || e === null || s === e) return false;
  const n = localNow(date, tz).minutes;
  return s < e ? n >= s && n < e : n >= s || n < e;
}

export function mediaTypeFromMime(mime = '') {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'document';
}

export const randInt = (min, max) => Math.floor(min + Math.random() * (max - min + 1));

/** Lowercase, unify Arabic letter forms, drop diacritics, punctuation and emoji, collapse spaces. */
export function normalizeReply(text) {
  return String(text ?? '').toLowerCase()
    .replace(/[ً-ْـ]/g, '') // tashkeel and tatweel
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}

const POLITE = /\b(please|pls|plz|thanks|thank you|thx|sorry)\b|لو سمحت|من فضلك|شكرا|لو سمحتي|معلش|يا ريت|ياريت/g;
// whole-message phrases only, after normalizeReply and dropping polite words, so "مش عايز اللون ده" is not an opt-out
const STOP_PHRASES = new Set([
  'stop', 'stop it', 'stop messages', 'stop messaging', 'stop sending', 'stop texting', 'stop messaging me', 'stop sending me messages',
  'unsubscribe', 'unsubscribe me', 'cancel', 'opt out', 'optout', 'remove me', 'remove my number', 'dont message me', 'do not message me',
  'ستوب', 'الغاء', 'الغاء الاشتراك', 'الغي الاشتراك', 'ايقاف', 'وقف', 'توقف', 'توقفوا', 'بطل', 'بطلوا', 'كفايه', 'كفايه رسايل',
  'مش عايز رسايل', 'مش عايزه رسايل', 'مش عاوز رسايل', 'مش عايز رسائل', 'مش عايزه رسائل', 'مش عايز رسايل تاني', 'مش عايزه رسايل تاني',
  'متبعتليش', 'متبعتليش تاني', 'متبعتش تاني', 'ماتبعتليش تاني', 'لا ترسل', 'لا ترسلوا', 'لا ترسل لي', 'ارجو عدم الارسال', 'ارجو عدم ارسال رسائل',
  'شيلني', 'شيل رقمي', 'امسح رقمي', 'احذف رقمي', 'امسحوا رقمي', 'احذفوا رقمي', 'الغوا الاشتراك',
]);
const JOIN_PHRASES = new Set(['اشترك', 'اشتراك', 'عايز اشترك', 'join', 'subscribe', 'start']);

/** 'stop', 'join' or '' for a customer's reply. */
export function replyIntent(text) {
  const t = normalizeReply(text).replace(POLITE, ' ').replace(/\s+/g, ' ').trim();
  if (STOP_PHRASES.has(t)) return 'stop';
  if (JOIN_PHRASES.has(t)) return 'join';
  return '';
}

const SHORTENER = /\b(?:bit\.ly|tinyurl\.com|t\.co|goo\.gl|cutt\.ly|rb\.gy|is\.gd|ow\.ly|shorturl\.at|tiny\.cc|rebrand\.ly)\//i;
const OPT_OUT_HINT = /\bstop\b|إلغاء|الغاء|ستوب|وقف/i;

/**
 * Rule checks a message gets before the AI review. Each issue: { version, level: 'fail'|'warn', text }.
 * @param {string[]} versions message templates
 * @param {{columns?: string[], hasMedia?: boolean}} ctx columns = imported contact fields
 */
export function messageChecks(versions, { columns = [], hasMedia = false } = {}) {
  const cols = new Set(['name', ...columns.map((c) => c.toLowerCase())]);
  const out = [];
  versions.forEach((v, i) => {
    const add = (level, text) => out.push({ version: i + 1, level, text });
    if (!v.trim()) { if (!hasMedia) add('fail', 'This version is empty'); return; }
    const masked = v.replace(/\{\{[^{}]*\}\}/g, '');
    if ((masked.match(/\{/g) || []).length !== (masked.match(/\}/g) || []).length) add('fail', 'A { or } is unmatched, so a word choice will show up as raw text');
    for (const [, key, fb] of v.matchAll(/\{\{\s*([^{}|]+?)\s*(\|[^{}]*)?\}\}/g)) {
      if (!fb && !cols.has(key.toLowerCase())) add('warn', `{{${key}}} isn't in your contact list, so it will be blank. Add a fallback like {{${key}|...}}`);
    }
    if (SHORTENER.test(v)) add('warn', 'Short links hide where they go. Use your full website address');
    if (!OPT_OUT_HINT.test(v)) add('warn', 'No opt-out line. Add something like "Reply STOP to stop these messages"');
    if (v.length > 1000) add('warn', `${v.length} characters is long for WhatsApp. Aim for under 1,000`);
  });
  return out;
}

// ---------- safety pack ----------

/** Warm-up ramp for a new number: [last day of the step, daily limit]. From day 15 the campaign's own limit applies. */
export const WARMUP = [[3, 20], [5, 30], [7, 50], [10, 80], [14, 120]];
export const WARMUP_DAYS = WARMUP.at(-1)[0];

/**
 * Day of the warm-up a number is on (1-based), or 0 once it is over.
 * @param {string|null} firstDay YYYY-MM-DD of its first send; null = not sent yet, so day 1
 * @param {string} today YYYY-MM-DD in the app's time zone
 * @returns {number}
 */
export function warmupDay(firstDay, today) {
  if (!firstDay) return 1;
  const d = Math.round((Date.parse(today) - Date.parse(firstDay)) / 86400000) + 1;
  return d > WARMUP_DAYS ? 0 : Math.max(1, d);
}

/** @param {number} day from warmupDay @returns {number} the ramp's daily limit, Infinity once warmed up */
export const warmupCap = (day) => (day ? WARMUP.find(([last]) => day <= last)[1] : Infinity);

/**
 * The part of a WhatsApp message id that is the same in the send result and in acks.
 * whatsapp-web.js serializes ids as `true_<chat>_<id>`, and either form may come back.
 * @param {unknown} id string or { _serialized, id }
 * @returns {string|null}
 */
export function msgKey(id) {
  const s = typeof id === 'string' ? id : id && typeof id === 'object' ? (id._serialized ?? id.id) : null;
  if (typeof s !== 'string' || !s) return null;
  return s.split('_').at(-1).slice(0, 200) || null;
}

const ACK_NAMES = { error: -1, failed: -1, pending: 0, server: 1, sent: 1, device: 2, delivered: 2, read: 3, played: 4 };
/**
 * whatsapp-web.js ack level: -1 failed, 1 sent, 2 delivered, 3 read, 4 played. null if unknown.
 * @param {unknown} v number or name
 * @returns {number|null}
 */
export function ackLevel(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v >= -1 && v <= 4) return v;
  if (typeof v === 'string' && /^-?\d$/.test(v)) return ackLevel(Number(v));
  return ACK_NAMES[String(v ?? '').toLowerCase()] ?? null;
}

/**
 * Auto-pause rules over a campaign's latest sends. Thresholds are Sadaa's own heuristics, not WhatsApp numbers.
 * @param {{ attempts: number, sent: number, optedOut: number, invalid: number, ackFailed: number }} w the window
 * @param {{ min: number, optoutPct: number, invalidPct: number, ackFailPct: number }} t
 * @returns {string|null} why to pause, or null
 */
export function guardReason(w, t) {
  const pct = (n, of) => Math.round((n / of) * 1000) / 10;
  if (w.sent >= t.min && pct(w.optedOut, w.sent) > t.optoutPct) {
    return `${w.optedOut} of the last ${w.sent} people messaged opted out (${pct(w.optedOut, w.sent)}%, the limit is ${t.optoutPct}%). People who don't want these messages report them, and reports get numbers banned`;
  }
  if (w.attempts >= t.min && pct(w.invalid, w.attempts) > t.invalidPct) {
    return `${w.invalid} of the last ${w.attempts} numbers are not on WhatsApp (${pct(w.invalid, w.attempts)}%, the limit is ${t.invalidPct}%). The list may be old or bought, which WhatsApp treats as spam`;
  }
  if (w.sent >= t.min && pct(w.ackFailed, w.sent) > t.ackFailPct) {
    return `WhatsApp failed to deliver ${w.ackFailed} of the last ${w.sent} messages (${pct(w.ackFailed, w.sent)}%, the limit is ${t.ackFailPct}%). The number may be limited`;
  }
  return null;
}
