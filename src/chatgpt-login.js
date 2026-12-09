// Sign in with ChatGPT (OAuth with PKCE), shared by Settings → AI and scripts/chatgpt-login.js.
// Contract: developers.openai.com/siwc/token-sharing-open-source/sign-in
// OpenAI only allows a loopback return address, http://127.0.0.1:<port>/auth/callback, never a server's domain.
import crypto from 'node:crypto';

export const PORT = 1455;
export const REDIRECT = `http://127.0.0.1:${PORT}/auth/callback`;
const RESOURCE = 'https://api.openai.com/v1';
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const authBase = () => process.env.CHATGPT_AUTH_URL || 'https://auth.openai.com'; // override only for tests
const random = () => crypto.randomBytes(32).toString('base64url');

/** Checks the ID token's signature, issuer, audience, expiry and nonce. Returns its claims. */
export async function verifyIdToken(idToken, { clientId, nonce, issuer, jwksUri }) {
  const [h, p, sig] = String(idToken).split('.');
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

/**
 * Starts one sign-in attempt. `saved` is the current credential (to sign in again to the same registration) or null.
 * Returns the link to open and the attempt, which holds the PKCE verifier and must stay on this machine.
 */
export async function startLogin({ saved, hostId }) {
  const oidc = await (await fetch(`${authBase()}/.well-known/openid-configuration`)).json();
  const attempt = { state: random(), nonce: random(), verifier: random(), clientId: saved?.client_id ?? null, subject: saved?.subject ?? null, hostId, oidc, at: Date.now() };
  const q = new URLSearchParams({
    client_id: attempt.clientId ?? 'dynamic_agent_client',
    ext_agent_host_id: hostId,
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: SCOPE,
    resource: RESOURCE,
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge_method: 'S256',
    code_challenge: crypto.createHash('sha256').update(attempt.verifier).digest('base64url'),
  });
  if (saved) {
    if (saved.id_token) q.set('id_token_hint', saved.id_token);
    if (saved.email) q.set('login_hint', saved.email);
  } else q.set('agent_name_hint', 'Sadaa');
  return { url: `${authBase()}/api/accounts/authorize?${q}`, attempt };
}

/** Finishes an attempt from the callback's query parameters. Returns the credential record to save. */
export async function finishLogin(attempt, params) {
  if (params.get('state') !== attempt.state) throw new Error('That sign-in answer is from another attempt. Start again');
  if (params.get('error')) throw new Error(params.get('error') === 'access_denied' ? 'You declined, so nothing was saved' : `Sign-in failed: ${params.get('error')}`);
  const returned = params.get('client_id');
  if (attempt.clientId && returned && returned !== attempt.clientId) throw new Error('OpenAI returned a different app registration, so nothing was changed');
  const clientId = attempt.clientId ?? returned;
  if (!clientId || clientId === 'dynamic_agent_client') throw new Error('OpenAI did not register Sadaa. Start again');
  if (!params.get('code')) throw new Error('The sign-in answer has no code. Start again');

  const r = await fetch(attempt.oidc.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code: params.get('code'), code_verifier: attempt.verifier, redirect_uri: REDIRECT, resource: RESOURCE }),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Could not finish sign-in (${t.error ?? r.status}). Start again`);
  const claims = await verifyIdToken(t.id_token, { clientId, nonce: attempt.nonce, issuer: attempt.oidc.issuer, jwksUri: attempt.oidc.jwks_uri });
  if (attempt.subject && attempt.subject !== claims.sub) throw new Error('You signed in to a different ChatGPT account. Disconnect first to switch accounts');
  const scopes = String(t.scope ?? '').split(' ').filter(Boolean);
  if (!scopes.includes('chatgpt.tokens.use.direct')) throw new Error('Signed in, but use of your ChatGPT plan was not allowed. Start again and allow it');
  return {
    email: claims.email ?? '', issuer: claims.iss, subject: claims.sub, client_id: clientId, ext_agent_host_id: attempt.hostId,
    id_token: t.id_token, access_token: t.access_token, refresh_token: t.refresh_token, token_type: t.token_type,
    expires_in: t.expires_in, scopes, saved_at: new Date().toISOString(),
  };
}
