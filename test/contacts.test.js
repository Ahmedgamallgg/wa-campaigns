import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sadaa-'));
process.env.DATA_DIR = dir;
const { db, saveCheck, freshSince } = await import('../src/db.js');

test('saveCheck records the result and a later check overwrites it', () => {
  saveCheck('201012345601', true, '201012345601@c.us');
  saveCheck('201012345601', false, null);
  const k = db.prepare('SELECT on_whatsapp, wa_id, checked_at FROM contacts WHERE phone = ?').get('201012345601');
  assert.equal(k.on_whatsapp, 0);
  assert.equal(k.wa_id, null);
  assert.ok(k.checked_at >= freshSince());
});

test('saveCheck keeps the name and columns from an import', () => {
  db.prepare("INSERT INTO contacts (phone, name, vars) VALUES ('201012345602', 'Mona', '{\"city\":\"Giza\"}')").run();
  saveCheck('201012345602', true, null);
  const k = db.prepare('SELECT name, vars, on_whatsapp FROM contacts WHERE phone = ?').get('201012345602');
  assert.deepEqual([k.name, JSON.parse(k.vars).city, k.on_whatsapp], ['Mona', 'Giza', 1]);
});

test('a check older than 7 days is stale', () => {
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
  assert.ok(old < freshSince());
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { pickVariant, mediaList } = await import('../src/worker.js');

test('versions and attachments split evenly and stay the same for a recipient', () => {
  const c = { message: 'A', alt_messages: '["B"]', media_path: '/m0', alt_media: '[{"path":"/m1"},{"path":"/m2"}]' };
  assert.equal(mediaList(c).length, 3);
  const picks = Array.from({ length: 600 }, (_, n) => pickVariant(c, n));
  const count = (f) => picks.reduce((m, p) => m.set(f(p), (m.get(f(p)) || 0) + 1), new Map());
  assert.deepEqual([...count((p) => p.message)].sort(), [['A', 300], ['B', 300]]);
  assert.deepEqual([...count((p) => p.mediaIndex)].sort(), [[0, 200], [1, 200], [2, 200]]);
  // every version meets every attachment, so neither one decides the other
  assert.equal(count((p) => `${p.message}${p.mediaIndex}`).size, 6);
  assert.deepEqual(pickVariant(c, 41), pickVariant(c, 41));
});

test('no attachment and no extra versions', () => {
  assert.deepEqual(pickVariant({ message: 'hi', alt_messages: '[]', media_path: null }, 7), { message: 'hi', mediaIndex: -1 });
});
