// Sign in with ChatGPT so Sadaa's AI runs on your ChatGPT plan instead of an API key.
// Easiest is the Continue with ChatGPT button in Settings → AI. This script is for a server with no browser nearby:
// run it on your own computer (npm run chatgpt-login), then upload the file it writes.
// Contract: developers.openai.com/siwc/token-sharing-open-source/sign-in
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { PORT, REDIRECT, startLogin, finishLogin } from '../src/chatgpt-login.js';

export { verifyIdToken } from '../src/chatgpt-login.js';

const DIR = path.join(os.homedir(), '.config', 'sadaa');
const FILE = path.join(DIR, 'chatgpt-auth.json');
const HOST_FILE = path.join(DIR, 'host-id');

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

async function main() {
  const saved = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : null;
  if (!fs.existsSync(HOST_FILE)) writePrivate(HOST_FILE, `urn:uuid:${crypto.randomUUID()}`);
  const { url: link, attempt } = await startLogin({ saved, hostId: fs.readFileSync(HOST_FILE, 'utf8').trim() });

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
      console.log('Opening your browser to sign in with ChatGPT. If it does not open, visit this link:\n');
      // the link may carry an ID token hint, so it is shown here only, never logged elsewhere
      console.log(`${link}\n`);
      execFile(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', [link], () => {});
    });
  });

  const cred = await finishLogin(attempt, callback);
  writePrivate(FILE, JSON.stringify(cred, null, 2));
  console.log(`Signed in${cred.email ? ` as ${cred.email}` : ''}. Saved ${FILE}

Next, in Sadaa: open Settings → AI → ChatGPT plan and upload that file.
(Or copy it into Sadaa's data folder as /app/data/chatgpt-auth.json, set AI_PROVIDER=chatgpt and restart.)
The server renews the sign-in by itself from then on. Don't use the same file in two places at once.`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e.message); process.exit(1); });
