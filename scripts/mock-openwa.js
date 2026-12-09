// Mock OpenWA gateway for local dev and tests. Only node:http, no deps.
import http from 'node:http';

const env = process.env;
const port = Number(env.MOCK_PORT) || 2785;
const apiKey = env.MOCK_API_KEY || 'test-key';
const retryAfter = Number(env.MOCK_RETRY_AFTER) || 20;
const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));

const cfg = {
  failRate: num(env.MOCK_FAIL_RATE, 0.05),
  rate429: num(env.MOCK_429_RATE, 0.03),
  failSession: env.MOCK_FAIL_SESSION || null,
  delayMs: num(env.MOCK_DELAY_MS, 0), // answer sends this late (the send still happens), to test timeouts
};
const replies = new Map(); // Idempotency-Key -> stored response, like OpenWA's replay

const sessions = ['s1', 's2'].map((id, i) => ({
  id,
  name: `Mock ${id}`,
  status: env[`MOCK_SESSION_STATUS_${id}`] || 'ready',
  phone: `20100000000${i + 1}`,
  pushName: `Mock ${i + 1}`,
  restriction: null,
  lastError: null,
}));
const sent = [];

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); } });
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://mock');
  const p = url.pathname;

  if (p === '/__mock/sent' && req.method === 'GET') return send(res, 200, sent);
  if (p === '/__mock/config' && req.method === 'POST') {
    const b = await readJson(req);
    if (b.failRate !== undefined) cfg.failRate = Number(b.failRate) || 0;
    if (b.rate429 !== undefined) cfg.rate429 = Number(b.rate429) || 0;
    if (b.failSession !== undefined) cfg.failSession = b.failSession || null;
    if (b.delayMs !== undefined) cfg.delayMs = Number(b.delayMs) || 0;
    return send(res, 200, cfg);
  }

  if (req.headers['x-api-key'] !== apiKey) return send(res, 401, { statusCode: 401, message: 'Invalid API key' });
  if (p === '/api/sessions' && req.method === 'GET') return send(res, 200, sessions);

  const m = p.match(/^\/api\/sessions\/([^/]+)(\/.*)$/);
  if (!m) return send(res, 404, { statusCode: 404, message: 'Not found' });
  const id = decodeURIComponent(m[1]);
  const rest = m[2];
  if (!sessions.some((s) => s.id === id)) return send(res, 404, { statusCode: 404, message: `Session ${id} not found` });

  if (rest === '/qr' && req.method === 'GET') return send(res, 200, { qr: 'mock' });

  const check = rest.match(/^\/contacts\/check\/([^/]+)$/);
  if (check && req.method === 'GET') {
    const number = decodeURIComponent(check[1]);
    return send(res, 200, { number, exists: !number.endsWith('99'), whatsappId: `${number}@c.us` });
  }

  const sendRoute = rest.match(/^\/messages\/send-(text|image|video|audio|document)$/);
  if (sendRoute && req.method === 'POST') {
    const body = await readJson(req);
    if (cfg.failSession === id) return send(res, 500, { statusCode: 500, message: 'Mock: session always fails' });
    const r = Math.random();
    if (r < cfg.rate429) {
      return send(res, 429, { statusCode: 429, message: 'Send pacing limited', code: 'SEND_PACING_LIMITED', retryAfterSeconds: retryAfter });
    }
    if (r < cfg.rate429 + cfg.failRate) return send(res, 500, { statusCode: 500, message: 'Mock: random failure' });
    if (!body.chatId) return send(res, 400, { statusCode: 400, message: 'chatId is required' });
    const type = sendRoute[1];
    const key = req.headers['idempotency-key'];
    if (key && replies.has(key)) {
      res.setHeader('Idempotent-Replayed', 'true');
      return send(res, 201, replies.get(key));
    }
    const ts = Date.now();
    sent.push({ session: id, type, chatId: body.chatId, key, ...(type === 'text' ? { text: body.text } : { caption: body.caption }), ts });
    const out = { messageId: `mock_${ts}_${sent.length}`, timestamp: Math.floor(ts / 1000) };
    if (key) replies.set(key, out);
    if (cfg.delayMs) await new Promise((r) => setTimeout(r, cfg.delayMs));
    return send(res, 201, out);
  }

  send(res, 404, { statusCode: 404, message: 'Not found' });
}

http.createServer((req, res) => {
  res.on('finish', () => console.log(`${req.method} ${req.url} ${res.statusCode}`));
  handle(req, res).catch((e) => { console.error(e); send(res, 500, { statusCode: 500, message: e.message }); });
}).listen(port, () => console.log(`mock OpenWA on :${port} (key ${apiKey}, failRate ${cfg.failRate}, rate429 ${cfg.rate429}, failSession ${cfg.failSession})`));
