import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePhone, savedContactPhone, parsePhone, likelyCountry, spin, fillVars, renderMessage, inQuietHours, mediaTypeFromMime, whyInvalid } from '../src/utils.js';

test('savedContactPhone keeps only saved, unblocked contacts with a real number', () => {
  assert.equal(savedContactPhone({ id: '201011112222@c.us', isMyContact: true, isBlocked: false }), '201011112222');
  assert.equal(savedContactPhone({ id: '201011112222@c.us', isMyContact: false }), null);
  assert.equal(savedContactPhone({ id: '201011112222@c.us', isMyContact: true, isBlocked: true }), null);
  assert.equal(savedContactPhone({ id: '1234567890@lid', isMyContact: true }), null);
  assert.equal(savedContactPhone({ id: 42, isMyContact: true }), null);
  assert.equal(savedContactPhone(null), null);
});

test('normalizePhone', () => {
  assert.equal(normalizePhone('01012345678', 'EG'), '201012345678');
  assert.equal(normalizePhone('+20 101 234 5678', 'EG'), '201012345678');
  assert.equal(normalizePhone('00201012345678', 'EG'), '201012345678');
  assert.equal(normalizePhone('201012345678', 'EG'), '201012345678');
  assert.equal(normalizePhone('1012345678', 'EG'), '201012345678');
  assert.equal(normalizePhone('2.01012345678E+11', 'EG'), '201012345678');
  assert.equal(normalizePhone('٠١٠١٢٣٤٥٦٧٨', 'EG'), '201012345678');
  assert.equal(normalizePhone('+447911123456', 'EG'), '447911123456');
  assert.equal(normalizePhone('123', 'EG'), null);
  assert.equal(normalizePhone('abc', 'EG'), null);
  assert.equal(normalizePhone('', 'EG'), null);
  assert.equal(normalizePhone('+1234567890123456', 'EG'), null);
});

test('parsePhone detects the country from the number', () => {
  // with a country code: kept, whatever the default
  assert.deepEqual(parsePhone('966501234567', 'EG'), { phone: '966501234567', country: 'SA', assumed: false });
  assert.deepEqual(parsePhone('+971501234567', 'EG'), { phone: '971501234567', country: 'AE', assumed: false });
  // no country code: the given country, flagged as assumed
  assert.deepEqual(parsePhone('01012345678', 'EG'), { phone: '201012345678', country: 'EG', assumed: true });
  assert.deepEqual(parsePhone('0501234567', 'SA'), { phone: '966501234567', country: 'SA', assumed: true });
  // local numbers are ambiguous (0501234567 is also an Egyptian landline), so the file's country decides
  assert.equal(parsePhone('0501234567', 'EG').phone, '20501234567');
  assert.equal(parsePhone('01012345678', null), null);
});

test('likelyCountry picks the most common country in the list', () => {
  assert.equal(likelyCountry(['+966501234567', '966501234568', '+201012345678', '0501234567']), 'SA');
  assert.equal(likelyCountry(['01012345678', '01112345678'], 'EG'), 'EG');
  assert.equal(likelyCountry([], 'AE'), 'AE');
  // one number each from 3 countries, but the local numbers only fit Egypt
  assert.equal(likelyCountry(['+966501234567', '00971501234567', '201212345678', '01012345678', '01112345678'], 'EG'), 'EG');
});

test('spin', () => {
  assert.equal(spin('{Hi|Hello}', () => 0), 'Hi');
  assert.equal(spin('{Hi|Hello}', () => 0.99), 'Hello');
  assert.equal(spin('{a|{b|c}}', () => 0.99), 'c');
  assert.equal(spin('{a|{b|c}}', () => 0), 'a');
  assert.equal(spin('{{name}} {x|y}', () => 0), '{{name}} x');
  assert.equal(spin('no braces {single}', () => 0), 'no braces {single}');
});

test('fillVars', () => {
  assert.equal(fillVars('Hi {{Name}}', { name: 'Ali' }), 'Hi Ali');
  assert.equal(fillVars('Hi {{name|friend}}', {}), 'Hi friend');
  assert.equal(fillVars('Hi {{ name | friend }}', { NAME: '' }), 'Hi  friend ');
  assert.equal(fillVars('Hi {{missing}}', {}), 'Hi ');
});

test('renderMessage', () => {
  assert.equal(renderMessage('{Hi|Hey} {{name|there}}  \nbye  ', { name: 'Sara' }, () => 0), 'Hi Sara\nbye');
});

test('inQuietHours', () => {
  const at = (h, m) => new Date(Date.UTC(2026, 0, 1, h, m)); // UTC tz below
  assert.equal(inQuietHours('23:00', '08:00', at(2, 0), 'UTC'), true);
  assert.equal(inQuietHours('23:00', '08:00', at(23, 30), 'UTC'), true);
  assert.equal(inQuietHours('23:00', '08:00', at(12, 0), 'UTC'), false);
  assert.equal(inQuietHours('23:00', '08:00', at(8, 0), 'UTC'), false);
  assert.equal(inQuietHours('13:00', '14:00', at(13, 30), 'UTC'), true);
  assert.equal(inQuietHours('', '', at(13, 30), 'UTC'), false);
});

test('mediaTypeFromMime', () => {
  assert.equal(mediaTypeFromMime('image/png'), 'image');
  assert.equal(mediaTypeFromMime('application/pdf'), 'document');
});

import { replyIntent } from '../src/utils.js';

test('replyIntent catches opt-outs in English and Egyptian Arabic', () => {
  for (const t of ['STOP', 'stop please', 'Stop!!', 'please stop', 'Unsubscribe', 'إلغاء', 'الغاء الاشتراك', 'ستوب 🙏', 'مش عايز رسايل تاني لو سمحت',
    'متبعتليش تاني', 'احذف رقمي من فضلك', 'كفاية', 'توقّف'])
    assert.equal(replyIntent(t), 'stop', t);
});

test('replyIntent ignores ordinary replies that contain stop words', () => {
  for (const t of ['مش عايز اللون ده', 'stop by tomorrow?', 'cancel my order please send a new one', 'الغاء الطلب', 'بكام؟', '', 'لا'])
    assert.equal(replyIntent(t), '', t);
});

test('replyIntent recognises the join word', () => {
  assert.equal(replyIntent('اشترك'), 'join');
  assert.equal(replyIntent('أشترك.'), 'join');
});

import { messageChecks } from '../src/utils.js';

test('messageChecks flags rule problems and passes a clean message', () => {
  assert.deepEqual(messageChecks(['أهلاً {{name}}، خصم ٢٠٪ من متجر ليلى. ابعت إلغاء لو مش عايز رسايل']), []);
  const texts = messageChecks(['Hi {{city}} {see|look} bit.ly/x {oops', ''], { columns: [] }).map((x) => `${x.version}:${x.level}`);
  assert.deepEqual(texts, ['1:fail', '1:warn', '1:warn', '1:warn', '2:fail']);
  assert.deepEqual(messageChecks(['Hi {{city|there}} reply STOP'], {}), []);
  assert.deepEqual(messageChecks(['', 'x STOP'], { hasMedia: true }), []);
  assert.deepEqual(messageChecks(['Hi {{City}} STOP'], { columns: ['city'] }), []);
});

test('whyInvalid says why a phone cell was skipped', () => {
  assert.equal(whyInvalid('call after 5', 'EG'), 'Text, not a number');
  assert.equal(whyInvalid('', 'EG'), 'Empty phone cell');
  assert.equal(whyInvalid('0101234', 'EG'), 'Too short for a phone number in Egypt');
  assert.equal(whyInvalid('01912345678', 'EG'), 'Not a valid phone number in Egypt, and no country code fits it');
  assert.match(whyInvalid('+20 12', 'EG'), /country code it starts with/);
});

import { warmupDay, warmupCap, msgKey, ackLevel, guardReason } from '../src/utils.js';

test('warm-up ramp: day 1 before the first send, rises, ends after 14 days', () => {
  assert.equal(warmupDay(null, '2026-12-11'), 1);
  assert.equal(warmupDay('2026-12-11', '2026-12-11'), 1);
  assert.equal(warmupDay('2026-12-01', '2026-12-11'), 11);
  assert.equal(warmupDay('2026-11-28', '2026-12-11'), 14);
  assert.equal(warmupDay('2026-11-27', '2026-12-11'), 0);
  assert.deepEqual([1, 3, 4, 5, 6, 7, 8, 10, 11, 14].map(warmupCap), [20, 20, 30, 30, 50, 50, 80, 80, 120, 120]);
  assert.equal(warmupCap(0), Infinity);
});

test('msgKey matches a send id to its ack in either form', () => {
  assert.equal(msgKey('true_201011112222@c.us_3EB0ABC'), '3EB0ABC');
  assert.equal(msgKey('3EB0ABC'), '3EB0ABC');
  assert.equal(msgKey({ _serialized: 'true_201011112222@c.us_3EB0ABC', id: '3EB0ABC' }), '3EB0ABC');
  assert.equal(msgKey(null), null);
  assert.equal(msgKey(42), null);
});

test('ackLevel reads numbers and names', () => {
  assert.deepEqual([2, '3', 'read', 'DELIVERED', 'failed', -1, 'played'].map(ackLevel), [2, 3, 3, 2, -1, -1, 4]);
  assert.equal(ackLevel('nonsense'), null);
  assert.equal(ackLevel(9), null);
});

test('guardReason trips on opt-outs, invalid numbers and failed delivery, only with enough sends', () => {
  const t = { min: 50, optoutPct: 2, invalidPct: 20, ackFailPct: 10 };
  const base = { attempts: 100, sent: 100, optedOut: 0, invalid: 0, ackFailed: 0 };
  assert.equal(guardReason(base, t), null);
  assert.match(guardReason({ ...base, optedOut: 3 }, t), /3 of the last 100 people messaged opted out/);
  assert.equal(guardReason({ ...base, optedOut: 2 }, t), null); // exactly 2% is allowed
  assert.equal(guardReason({ ...base, attempts: 30, sent: 30, optedOut: 5 }, t), null); // too few to judge
  assert.match(guardReason({ ...base, sent: 75, invalid: 25 }, t), /not on WhatsApp/);
  assert.match(guardReason({ ...base, ackFailed: 11 }, t), /failed to deliver/);
});
