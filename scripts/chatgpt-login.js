// Sign in with ChatGPT so Sadaa's AI runs on your ChatGPT plan instead of an API key.
// Run it on your own computer (it needs a browser): npm run chatgpt-login
// Then copy the file it writes into the server's data folder as chatgpt-auth.json.
// Contract: developers.openai.com/siwc/token-sharing-open-source/sign-in
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const AUTH = process.env.CHATGPT_AUTH_URL || 'https://auth.openai.com';
const DIR = path.join(os.homedir(), '.config', 'sadaa');
const FILE = path.join(DIR, 'chatgpt-auth.json');
const HOST_FILE = path.join(DIR, 'host-id');
const PORT = 1455;
const REDIRECT = `http://127.0.0.1:${PORT}/auth/callback`;
const RESOURCE = 'https://api.openai.com/v1';
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const random = () => b64url(crypto.randomBytes(32));

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** Checks the ID token's signature, issuer, audience, expiry and nonce. Returns its claims. */
export async function verifyIdToken(idToken, { clientId, nonce, issuer, jwksUri }) {
  const [h, p, sig] = idToken.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url'));
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  const { keys } = await (await fetch(jwksUri)).json();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk || header.alg !== 'RS256') throw new Error('ID token is signed with an unknown key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url'));
  if (!ok) throw new Error('ID token signature is invalid');
  if (claims.iss !== issuer) throw new Error('ID token issuer is wrong');
  if (![].concat(claims.aud).includes(clientId)) throw new Error('ID token is for another app');
  if (claims.exp * 1000 < Date.now()) throw new Error('ID token has expired');
  if (claims.nonce !== nonce) throw new Error('ID token nonce does not match');
  return claims;
}

async function main() {
  const saved = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : null;
  if (!fs.existsSync(HOST_FILE)) writePrivate(HOST_FILE, `urn:uuid:${crypto.randomUUID()}`);
  const hostId = fs.readFileSync(HOST_FILE, 'utf8').trim();
  const oidc = await (await fetch(`${AUTH}/.well-known/openid-configuration`)).json();

  const state = random(), nonce = random(), verifier = random();
  const q = new URLSearchParams({
    client_id: saved?.client_id ?? 'dynamic_agent_client',
    ext_agent_host_id: hostId,
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: SCOPE,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge_method: 'S256',
    code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
  });
  if (saved) {
    if (saved.id_token) q.set('id_token_hint', saved.id_token);
    if (saved.email) q.set('login_hint', saved.email);
  } else q.set('agent_name_hint', 'Sadaa');

  const callback = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, REDIRECT);
      if (url.pathname !== '/auth/callback') { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('Done. You can close this tab and go back to the terminal.');
      server.close();
      resolve(url.searchParams);
    });
    server.on('error', (e) => reject(e.code === 'EADDRINUSE' ? new Error(`Port ${PORT} is busy. Close the app using it and try again`) : e));
    server.listen(PORT, '127.0.0.1', () => {
      const link = `${AUTH}/api/accounts/authorize?${q}`;
      console.log('Opening your browser to sign in with ChatGPT. If it does not open, visit this link:\n');
      // the link may carry an ID token hint, so it is shown here only, never logged elsewhere
      console.log(`${link}\n`);
      execFile(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', [link], () => {});
    });
  });

  if (callback.get('state') !== state) throw new Error('Sign-in answer did not match this attempt. Run it again');
  if (callback.get('error')) throw new Error(callback.get('error') === 'access_denied' ? 'You declined, so nothing was saved' : `Sign-in failed: ${callback.get('error')}`);
  const clientId = saved?.client_id ?? callback.get('client_id');
  if (!clientId || clientId === 'dynamic_agent_client') throw new Error('OpenAI did not register Sadaa. Run it again');
  if (saved && callback.get('client_id') && callback.get('client_id') !== saved.client_id) throw new Error('OpenAI returned a different app registration, so nothing was changed');

  const r = await fetch(oidc.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code: callback.get('code'), code_verifier: verifier, redirect_uri: REDIRECT, resource: RESOURCE }),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Could not finish sign-in (${t.error ?? r.status}). Run it again`);
  const claims = await verifyIdToken(t.id_token, { clientId, nonce, issuer: oidc.issuer, jwksUri: oidc.jwks_uri });
  if (saved && saved.subject !== claims.sub) throw new Error('You signed in to a different ChatGPT account. Delete ~/.config/sadaa/chatgpt-auth.json to switch accounts');
  const scopes = String(t.scope ?? '').split(' ').filter(Boolean);
  if (!scopes.includes('chatgpt.tokens.use.direct')) throw new Error('Signed in, but use of your ChatGPT plan was not allowed. Run it again and allow it');

  writePrivate(FILE, JSON.stringify({
    email: claims.email ?? '', issuer: claims.iss, subject: claims.sub, client_id: clientId, ext_agent_host_id: hostId,
    id_token: t.id_token, access_token: t.access_token, refresh_token: t.refresh_token, token_type: t.token_type,
    expires_in: t.expires_in, scopes, saved_at: new Date().toISOString(),
  }, null, 2));
  console.log(`Signed in${claims.email ? ` as ${claims.email}` : ''}. Saved ${FILE}

Next, on the server:
  1. Copy that file into Sadaa's data folder as chatgpt-auth.json (e.g. scp it, then docker cp it to /app/data/chatgpt-auth.json)
  2. Set AI_PROVIDER=chatgpt and restart Sadaa
The server renews the sign-in by itself from then on. Don't use the same file in two places at once.`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e.message); process.exit(1); });
