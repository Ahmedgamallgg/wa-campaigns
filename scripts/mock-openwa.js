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

// MOCK_SESSION_NAMES=sales,support renames the two numbers, e.g. for screenshots
const names = (env.MOCK_SESSION_NAMES || '').split(',');
const sessions = ['s1', 's2'].map((id, i) => ({
  id,
  name: names[i] || `Mock ${id}`,
  status: env[`MOCK_SESSION_STATUS_${id}`] || 'ready',
  phone: `20100000000${i + 1}`,
  pushName: names[i] || `Mock ${i + 1}`,
  restriction: null,
  lastError: null,
}));
const sent = [];
// a stand-in image for the QR (OpenWA sends a PNG data URL); a checker pattern is enough to see it render
const MOCK_QR = `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21" shape-rendering="crispEdges">${
  Array.from({ length: 441 }, (_, i) => ((i * 7 + (i % 21) * 3) % 5 < 2 ? `<rect x="${i % 21}" y="${Math.floor(i / 21)}" width="1" height="1"/>` : '')).join('')}</svg>`).toString('base64')}`;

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
    // { "restrict": { "s1": "reachout_timelock" } } restricts a number; null lifts it
    for (const [sid, kind] of Object.entries(b.restrict || {})) { const ses = sessions.find((x) => x.id === sid); if (ses) ses.restriction = kind || null; }
    return send(res, 200, cfg);
  }

  // pretend the phone scanned the code: POST /__mock/link/<id> { phone }
  const link = p.match(/^\/__mock\/link\/([^/]+)$/);
  if (link && req.method === 'POST') {
    const s = sessions.find((x) => x.id === decodeURIComponent(link[1]));
    if (!s) return send(res, 404, { message: 'no such session' });
    Object.assign(s, { status: 'ready', phone: (await readJson(req)).phone || `2010000${String(sessions.indexOf(s)).padStart(5, '0')}` });
    return send(res, 200, s);
  }

  if (req.headers['x-api-key'] !== apiKey) return send(res, 401, { statusCode: 401, message: 'Invalid API key' });
  if (p === '/api/sessions' && req.method === 'GET') return send(res, 200, sessions);
  if (p === '/api/sessions' && req.method === 'POST') {
    const { name } = await readJson(req);
    if (!/^[A-Za-z0-9-]{3,50}$/.test(name || '')) return send(res, 400, { statusCode: 400, message: ['name must be 3-50 letters, numbers or hyphens'] });
    if (sessions.some((s) => s.name === name)) return send(res, 409, { statusCode: 409, message: 'Session name already exists' });
    const s = { id: `sess-${sessions.length + 1}`, name, status: 'created', phone: null, pushName: null, restriction: null, lastError: null };
    sessions.push(s);
    return send(res, 201, s);
  }

  const m = p.match(/^\/api\/sessions\/([^/]+)(\/.*)?$/);
  if (!m) return send(res, 404, { statusCode: 404, message: 'Not found' });
  const id = decodeURIComponent(m[1]);
  const rest = m[2] ?? '';
  if (!sessions.some((s) => s.id === id)) return send(res, 404, { statusCode: 404, message: `Session ${id} not found` });

  const ses = sessions.find((s) => s.id === id);
  if (rest === '' && req.method === 'DELETE') {
    sessions.splice(sessions.indexOf(ses), 1);
    res.writeHead(204).end();
    return;
  }
  if (rest.startsWith('/contacts?') || rest === '/contacts') {
    if (ses.status !== 'ready') return send(res, 400, { statusCode: 400, message: 'Session is not started' });
    const all = [
      { id: '201011112222@c.us', number: '201011112222', name: 'Mona (phone)', pushName: 'Mona', isMyContact: true, isBlocked: false },
      { id: '201033334444@c.us', number: '201033334444', name: 'Karim Supplier', isMyContact: true, isBlocked: false },
      { id: '201055556666@c.us', number: '201055556666', pushName: 'Not saved', isMyContact: false, isBlocked: false },
      { id: '201077778888@c.us', number: '201077778888', name: 'Blocked guy', isMyContact: true, isBlocked: true },
      { id: '1234567890@lid', number: '', name: 'Hidden number', isMyContact: true, isBlocked: false },
    ];
    const q = new URL(req.url, 'http://mock').searchParams;
    const off = Number(q.get('offset') || 0);
    return send(res, 200, all.slice(off, off + Number(q.get('limit') || 1000)));
  }
  if (rest === '/logout' && req.method === 'POST') {
    if (ses.status !== 'ready') return send(res, 409, { statusCode: 409, message: 'Session has no linked WhatsApp device' });
    Object.assign(ses, { status: 'disconnected', phone: null });
    return send(res, 200, ses);
  }
  if (rest === '/start' && req.method === 'POST') {
    if (!['created', 'disconnected', 'failed'].includes(ses.status)) return send(res, 400, { statusCode: 400, message: 'Session already started' });
    ses.status = 'initializing';
    setTimeout(() => { if (ses.status === 'initializing') ses.status = 'qr_ready'; }, 800);
    return send(res, 200, ses);
  }
  if (rest === '/webhooks' && req.method === 'POST') {
    const b = await readJson(req);
    console.log(`mock: webhook for ${id} -> ${b.url} [${b.events}]`);
    return send(res, 201, { id: `wh-${id}`, ...b });
  }
  if (rest === '/qr' && req.method === 'GET') {
    if (ses.status !== 'qr_ready') return send(res, 400, { statusCode: 400, message: 'QR code not available' });
    return send(res, 200, { qrCode: MOCK_QR, status: ses.status });
  }
  if (rest === '/pairing-code' && req.method === 'POST') {
    if (ses.status !== 'qr_ready') return send(res, 409, { statusCode: 409, message: 'Session is not waiting for pairing' });
    if (!/^\d{6,15}$/.test((await readJson(req)).phoneNumber || '')) return send(res, 400, { statusCode: 400, message: ['phoneNumber must be 6-15 digits'] });
    return send(res, 201, { pairingCode: 'ABCD1234', status: ses.status });
  }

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
