import { config } from './config.js';

export class OpenWAError extends Error {
  constructor(message, status = 0, code, retryAfterSeconds) {
    super(message);
    this.name = 'OpenWAError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

async function call(method, path, body, timeoutMs = 60000) {
  let res;
  try {
    res = await fetch(`${config.openwaUrl}/api${path}`, {
      method,
      headers: { 'X-API-Key': config.openwaApiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new OpenWAError(`OpenWA unreachable: ${e.message}`, 0);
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
  getQr: (id) => call('GET', `/sessions/${enc(id)}/qr`, null, 15000),
  checkNumber: (id, number) => call('GET', `/sessions/${enc(id)}/contacts/check/${enc(number)}`, null, 30000),
  sendText: (id, chatId, text) => call('POST', `/sessions/${enc(id)}/messages/send-text`, { chatId, text }),
  /** type: image|video|audio|document */
  async sendMedia(id, type, { chatId, base64, mimetype, filename, caption }) {
    const res = await call('POST', `/sessions/${enc(id)}/messages/send-${type}`, {
      chatId, base64, mimetype,
      ...(type === 'document' && filename ? { filename } : {}),
      ...(caption && type !== 'audio' ? { caption } : {}),
    }, 180000);
    // audio has no caption field in OpenWA, so the text goes as a follow-up message
    if (type === 'audio' && caption) await openwa.sendText(id, chatId, caption);
    return res;
  },
};
