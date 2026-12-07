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
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER, level TEXT NOT NULL DEFAULT 'info', message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);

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
