import { config } from './config.js';

export class OpenWAError extends Error {
  /** notSent: the request never reached OpenWA (connection refused / DNS), so nothing can have been sent */
  constructor(message, status = 0, code, retryAfterSeconds, notSent = false) {
    super(message);
    this.name = 'OpenWAError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.notSent = notSent;
  }
}

const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

async function call(method, path, body, timeoutMs = 60000, headers = {}) {
  let res;
  try {
    res = await fetch(`${config.openwaUrl}/api${path}`, {
      method,
      headers: { 'X-API-Key': config.openwaApiKey, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const code = e?.cause?.code;
    const timedOut = e?.name === 'TimeoutError';
    throw new OpenWAError(`OpenWA ${timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s` : `unreachable: ${code || e.message}`}`, 0,
      timedOut ? 'TIMEOUT' : code, undefined, NOT_SENT_CODES.has(code));
  }
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = Array.isArray(data?.message) ? data.message.join('; ') : data?.message || res.statusText;
    const ra = data?.retryAfterSeconds ?? (Number(res.headers.get('retry-after')) || undefined);
    throw new OpenWAError(`OpenWA ${res.status}: ${msg}`, res.status, data?.code, ra);
  }
  return data;
}

const enc = encodeURIComponent;
export const openwa = {
  listSessions: () => call('GET', '/sessions', null, 15000),
  // linking a new number: create, start (OpenWA then makes a QR), then scan the QR or enter a pairing code
  createSession: (name) => call('POST', '/sessions', { name }, 15000),
  startSession: (id) => call('POST', `/sessions/${enc(id)}/start`, null, 60000),
  addWebhook: (id, url) => call('POST', `/sessions/${enc(id)}/webhooks`, { url, events: ['message.received', 'message.ack', 'message.failed'] }, 15000),
  // removing a number: logout unlinks it from the phone (200, or 400/409 when there is nothing linked), then delete (204)
  logoutSession: (id) => call('POST', `/sessions/${enc(id)}/logout`, null, 30000),
  deleteSession: (id) => call('DELETE', `/sessions/${enc(id)}`, null, 30000),
  // saved contacts on the linked phone, a bare array, up to 1000 per page
  listContacts: (id, offset = 0) => call('GET', `/sessions/${enc(id)}/contacts?limit=1000&offset=${offset}`, null, 60000),
  getQr: (id) => call('GET', `/sessions/${enc(id)}/qr`, null, 15000),
  pairingCode: (id, phoneNumber) => call('POST', `/sessions/${enc(id)}/pairing-code`, { phoneNumber }, 30000),
  // [UNVERIFIED-OPENWA] from the docs: turns a privacy id (…@lid) into the phone number behind it
  phoneForLid: (id, lid) => call('GET', `/sessions/${enc(id)}/contacts/${enc(lid)}/phone`, null, 15000),
  checkNumber: (id, number) => call('GET', `/sessions/${enc(id)}/contacts/check/${enc(number)}`, null, 30000),
  // key: Idempotency-Key, so OpenWA replays instead of sending twice when the same send is retried
  sendText: (id, chatId, text, key) => call('POST', `/sessions/${enc(id)}/messages/send-text`, { chatId, text },
    config.sendTimeoutMs, key ? { 'Idempotency-Key': key } : {}),
  /** type: image|video|audio|document */
  async sendMedia(id, type, { chatId, base64, mimetype, filename, caption }, key) {
    const res = await call('POST', `/sessions/${enc(id)}/messages/send-${type}`, {
      chatId, base64, mimetype,
      ...(type === 'document' && filename ? { filename } : {}),
      ...(caption && type !== 'audio' ? { caption } : {}),
    }, config.sendTimeoutMs * 3, key ? { 'Idempotency-Key': key } : {});
    // audio has no caption field in OpenWA, so the text goes as a follow-up message with its own key
    if (type === 'audio' && caption) await openwa.sendText(id, chatId, caption, key && `${key}-caption`);
    return res;
  },
};
