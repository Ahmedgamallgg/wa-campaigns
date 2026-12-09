// Each provider against a local fake of its API. No real AI service is called.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ANSWER = JSON.stringify({ label: 'opt_out', confidence: 'high', reason: 'asks to stop' });
const seen = [];
let streamMode = 'ok';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };

const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  seen.push({ url: req.url, auth: req.headers.authorization, body });
  const json = (o) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(o));
  if (req.url === '/jwks') return json({ keys: [jwk] });
  if (req.url === '/api/accounts/oauth/token') return json({ access_token: 'fresh', refresh_token: 'r2', expires_in: 3600, scope: 'openid chatgpt.tokens.use.direct' });
  if (req.url === '/v1/chat/completions') return json({ id: 'c', object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: ANSWER } }] });
  if (req.url === '/v1/responses' && !JSON.parse(body).stream) {
    return json({ id: 'r', object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ANSWER, annotations: [] }] }] });
  }
  if (req.url === '/v1/responses') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (o) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
    if (streamMode === 'limit') send({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } });
    else {
      send({ type: 'response.output_text.delta', delta: ANSWER.slice(0, 10) });
      send({ type: 'response.output_text.delta', delta: ANSWER.slice(10) });
      send({ type: 'response.completed', response: { status: 'completed' } });
    }
    return res.end();
  }
  res.writeHead(404).end();
});

let base;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sadaa-ai-'));
let n = 0;
/** Imports ai.js fresh with these env values (it reads env once at import). */
async function load(vars) {
  for (const k of ['AI_PROVIDER', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENCODE_API_KEY', 'AI_MODEL']) delete process.env[k];
  Object.assign(process.env, { AI_BASE_URL: `${base}/v1`, CHATGPT_AUTH_URL: base, DATA_DIR: dir }, vars);
  return import(`../src/ai.js?v=${++n}`);
}

before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('openai: Responses API with strict JSON schema and the API key', async () => {
  const ai = await load({ AI_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test' });
  assert.equal(ai.aiName, 'OpenAI');
  assert.deepEqual(await ai.classifyReply('msh 3ayez'), JSON.parse(ANSWER));
  const req = seen.at(-1);
  assert.equal(req.auth, 'Bearer sk-test');
  const b = JSON.parse(req.body);
  assert.equal(b.model, 'gpt-6.2-sol');
  assert.equal(b.text.format.strict, true);
  assert.equal(b.store, false);
});

test('opencode: Chat Completions with the OpenCode key', async () => {
  const ai = await load({ AI_PROVIDER: 'opencode', OPENCODE_API_KEY: 'oc_sk_test', AI_MODEL: 'glm-5.3' });
  assert.equal((await ai.classifyReply('stop')).label, 'opt_out');
  const req = seen.at(-1);
  assert.equal(req.url, '/v1/chat/completions');
  assert.equal(req.auth, 'Bearer oc_sk_test');
  assert.equal(JSON.parse(req.body).model, 'glm-5.3');
});

test('chatgpt: off without the sign-in file, then refreshes an expiring token and streams', async () => {
  let ai = await load({ AI_PROVIDER: 'chatgpt' });
  assert.match(ai.aiProblem(), /chatgpt-login/);
  const file = path.join(dir, 'chatgpt-auth.json');
  fs.writeFileSync(file, JSON.stringify({ client_id: 'oaiapp_1', access_token: 'old', refresh_token: 'r1', expires_in: 60, saved_at: new Date().toISOString() }));
  ai = await load({ AI_PROVIDER: 'chatgpt' });
  assert.equal(ai.aiProblem(), '');
  assert.equal((await ai.classifyReply('remove me')).label, 'opt_out');
  const refresh = seen.find((s) => s.url === '/api/accounts/oauth/token');
  assert.match(refresh.body, /grant_type=refresh_token/);
  assert.match(refresh.body, /client_id=oaiapp_1/);
  const call = seen.at(-1);
  assert.equal(call.auth, 'Bearer fresh');
  const b = JSON.parse(call.body);
  assert.equal(b.stream, true);
  assert.equal(b.store, false);
  assert.equal('max_output_tokens' in b, false);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.refresh_token, 'r2');
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');

  streamMode = 'limit';
  await assert.rejects(ai.classifyReply('hi'), (e) => e instanceof ai.AiNeedsHuman && /usage limit/.test(e.message));
  streamMode = 'ok';
});

test('unknown provider turns AI off with a clear reason', async () => {
  const ai = await load({ AI_PROVIDER: 'gemini' });
  assert.equal(ai.aiEnabled(), false);
  assert.match(ai.aiProblem(), /not one of claude, openai, chatgpt, opencode/);
});

test('chatgpt-login checks the ID token signature, audience and nonce', async () => {
  const { verifyIdToken } = await import('../scripts/chatgpt-login.js');
  const sign = (claims) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
  };
  const opts = { clientId: 'oaiapp_1', nonce: 'n1', issuer: 'https://auth.openai.com', jwksUri: `${base}/jwks` };
  const good = { iss: opts.issuer, aud: 'oaiapp_1', sub: 'u1', nonce: 'n1', exp: Date.now() / 1000 + 60 };
  assert.equal((await verifyIdToken(sign(good), opts)).sub, 'u1');
  await assert.rejects(verifyIdToken(sign({ ...good, nonce: 'other' }), opts), /nonce/);
  await assert.rejects(verifyIdToken(sign({ ...good, aud: 'someone-else' }), opts), /another app/);
  const [h, p] = sign(good).split('.');
  await assert.rejects(verifyIdToken(`${h}.${p}.${Buffer.from('forged').toString('base64url')}`, opts), /signature/);
});
