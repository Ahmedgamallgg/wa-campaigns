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

/** Normalize to international digits, or null if invalid. */
export function normalizePhone(raw, cc = config.defaultCountryCode) {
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
  if (!d) return null;
  cc = String(cc || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (!plus && d.startsWith('0')) d = cc + d.slice(1);
  else if (!plus && cc && !d.startsWith(cc) && d.length <= 10) d = cc + d;
  return d.length >= 8 && d.length <= 15 ? d : null;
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
