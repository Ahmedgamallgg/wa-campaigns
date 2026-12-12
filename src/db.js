import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(path.join(config.dataDir, 'media'), { recursive: true });

export const db = new DatabaseSync(process.env.DB_PATH || path.join(config.dataDir, 'app.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT 'Untitled',
  status TEXT NOT NULL DEFAULT 'draft',
  message TEXT NOT NULL DEFAULT '',
  media_path TEXT, media_mime TEXT, media_name TEXT, media_type TEXT,
  session_ids TEXT NOT NULL DEFAULT '[]',
  min_delay INTEGER NOT NULL DEFAULT 25,
  max_delay INTEGER NOT NULL DEFAULT 60,
  daily_cap INTEGER NOT NULL DEFAULT 150,
  batch_size INTEGER NOT NULL DEFAULT 40,
  batch_pause INTEGER NOT NULL DEFAULT 10,
  quiet_start TEXT NOT NULL DEFAULT '',
  quiet_end TEXT NOT NULL DEFAULT '',
  check_numbers INTEGER NOT NULL DEFAULT 1,
  scheduled_at TEXT, paused_until TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at TEXT, finished_at TEXT
);
CREATE TABLE IF NOT EXISTS recipients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  vars TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  session_id TEXT, message_id TEXT, error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  UNIQUE(campaign_id, phone)
);
CREATE INDEX IF NOT EXISTS idx_recipients_cs ON recipients(campaign_id, status, id);
CREATE TABLE IF NOT EXISTS optouts (
  phone TEXT PRIMARY KEY, reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS session_daily (
  session_id TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, day)
);
CREATE TABLE IF NOT EXISTS contacts (
  phone TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  vars TEXT NOT NULL DEFAULT '{}',
  source TEXT NOT NULL DEFAULT '',
  consent TEXT NOT NULL DEFAULT '',
  on_whatsapp INTEGER, wa_id TEXT, checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- STOP or join messages whose sender couldn't be turned into a phone number (WhatsApp @lid ids)
CREATE TABLE IF NOT EXISTS unmapped_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender TEXT NOT NULL, intent TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- free-text replies from people we messaged, sorted by AI (P11). Exact STOP/join words never get here.
CREATE TABLE IF NOT EXISTS replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', text TEXT NOT NULL,
  label TEXT, confidence TEXT, reason TEXT NOT NULL DEFAULT '',
  -- pending: waiting for AI · done: sorted · review: a person decides · dismissed: handled
  status TEXT NOT NULL DEFAULT 'pending',
  opted_out INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS replies_status ON replies(status, id);
-- app settings saved from the UI (Settings → AI); they win over environment variables
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- one row per sending number: when it first sent (starts the warm-up ramp) and whether the owner skipped the ramp
CREATE TABLE IF NOT EXISTS senders (
  session_id TEXT PRIMARY KEY, first_day TEXT, warmup_off INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER, level TEXT NOT NULL DEFAULT 'info', message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);

// columns added after the first release; CREATE TABLE IF NOT EXISTS won't add them to an existing db
for (const [table, col, def] of [
  ['campaigns', 'checking', 'INTEGER NOT NULL DEFAULT 0'],
  // extra versions of the message and extra attachments, rotated across recipients
  ['campaigns', 'alt_messages', "TEXT NOT NULL DEFAULT '[]'"],
  ['campaigns', 'alt_media', "TEXT NOT NULL DEFAULT '[]'"],
  // last message review (P12) and a hash of the versions it covered
  ['campaigns', 'review', 'TEXT'],
  ['campaigns', 'review_hash', 'TEXT'],
  // the text each person actually got, for the inbox thread
  ['recipients', 'text', 'TEXT'],
  // inbox (P8): replies also hold messages sent from the inbox, and whether a person has dealt with them
  // status 'none' = not part of AI sorting (AI off, STOP words, outgoing)
  ['replies', 'direction', "TEXT NOT NULL DEFAULT 'in'"],
  ['replies', 'session_id', 'TEXT'],
  ['replies', 'handled', 'INTEGER NOT NULL DEFAULT 0'],
  // safety pack: skip people another campaign messaged in the last N days who never replied (0 = off)
  ['campaigns', 'skip_recent_days', 'INTEGER NOT NULL DEFAULT 7'],
  // why Sadaa paused the campaign by itself; the auto-pause rules only look at sends after guard_since
  ['campaigns', 'pause_reason', 'TEXT'],
  ['campaigns', 'guard_since', 'TEXT'],
  // when the worker finished with a recipient (sent, invalid, failed), for the auto-pause window
  ['recipients', 'done_at', 'TEXT'],
  // delivery ticks from message.ack: msg_key matches the ack to the send
  ['recipients', 'msg_key', 'TEXT'],
  ['recipients', 'delivered_at', 'TEXT'],
  ['recipients', 'read_at', 'TEXT'],
  ['recipients', 'ack_failed', 'INTEGER NOT NULL DEFAULT 0'],
  // contacts: deal stage ('' | interested | ordered | paid | lost) and free tags (JSON array)
  ['contacts', 'stage', "TEXT NOT NULL DEFAULT ''"],
  ['contacts', 'tags', "TEXT NOT NULL DEFAULT '[]'"],
  // follow-up: one more message N days after the first, to people who haven't replied
  ['campaigns', 'followup_on', 'INTEGER NOT NULL DEFAULT 0'],
  ['campaigns', 'followup_text', "TEXT NOT NULL DEFAULT ''"],
  ['campaigns', 'followup_days', 'INTEGER NOT NULL DEFAULT 3'],
  ['campaigns', 'followup_if_read', 'INTEGER NOT NULL DEFAULT 0'],
  // followup_status: NULL = not yet · sent · skipped (replied, opted out, ordered) · failed
  ['recipients', 'followup_status', 'TEXT'],
  ['recipients', 'followup_at', 'TEXT'],
  ['recipients', 'followup_text', 'TEXT'],
  ['recipients', 'followup_error', 'TEXT'],
]) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}

db.exec(`CREATE INDEX IF NOT EXISTS replies_phone ON replies(phone, id);
CREATE INDEX IF NOT EXISTS idx_recipients_phone ON recipients(phone, status, sent_at);
CREATE INDEX IF NOT EXISTS idx_recipients_msg ON recipients(msg_key);
CREATE INDEX IF NOT EXISTS idx_recipients_done ON recipients(campaign_id, done_at);
-- "sent since X" counts on Today and Numbers (polled every 5 s) read a date range instead of every recipient
-- partial, not (status, sent_at): with no ANALYZE stats SQLite would pick a status index for msg_key lookups and scan
-- covering (session_id, phone) so the per-number 7-day stats never touch the table
CREATE INDEX IF NOT EXISTS idx_recipients_sent ON recipients(sent_at, session_id, phone) WHERE status = 'sent';
-- the follow-up loop runs every second; only people still waiting for one are in this index
CREATE INDEX IF NOT EXISTS idx_recipients_followup ON recipients(campaign_id, sent_at) WHERE status = 'sent' AND followup_status IS NULL;
CREATE INDEX IF NOT EXISTS idx_contacts_updated ON contacts(updated_at);`);
// numbers that sent before the senders table existed keep their real first day, so they don't restart the warm-up
db.exec(`INSERT OR IGNORE INTO senders (session_id, first_day) SELECT session_id, substr(MIN(sent_at), 1, 10) FROM recipients
  WHERE sent_at IS NOT NULL AND session_id IS NOT NULL GROUP BY session_id`);

/** A WhatsApp check younger than this is trusted instead of checking again. */
export const CHECK_FRESH_MS = 7 * 24 * 3600 * 1000;
export const freshSince = () => new Date(Date.now() - CHECK_FRESH_MS).toISOString();

/** Record a WhatsApp check result for a phone in the contact book. */
export function saveCheck(phone, exists, waId) {
  db.prepare(`INSERT INTO contacts (phone, on_whatsapp, wa_id, checked_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(phone) DO UPDATE SET on_whatsapp = excluded.on_whatsapp, wa_id = excluded.wa_id, checked_at = excluded.checked_at`)
    .run(phone, exists ? 1 : 0, waId ?? null, new Date().toISOString());
}

/** Run fn inside a transaction; rolls back on throw. Not re-entrant. */
export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

let logCount = 0;
export function logEvent(campaignId, level, message) {
  db.prepare('INSERT INTO events (campaign_id, level, message) VALUES (?, ?, ?)').run(campaignId ?? null, level, String(message).slice(0, 1000));
  if (++logCount % 200 === 0) db.prepare('DELETE FROM events WHERE id <= (SELECT MAX(id) - 5000 FROM events)').run();
}
