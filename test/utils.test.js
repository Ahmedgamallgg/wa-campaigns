import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePhone, spin, fillVars, renderMessage, inQuietHours, mediaTypeFromMime } from '../src/utils.js';

test('normalizePhone', () => {
  assert.equal(normalizePhone('01012345678', '20'), '201012345678');
  assert.equal(normalizePhone('+20 101 234 5678', '20'), '201012345678');
  assert.equal(normalizePhone('00201012345678', '20'), '201012345678');
  assert.equal(normalizePhone('201012345678', '20'), '201012345678');
  assert.equal(normalizePhone('1012345678', '20'), '201012345678');
  assert.equal(normalizePhone('2.01012345678E+11', '20'), '201012345678');
  assert.equal(normalizePhone('٠١٠١٢٣٤٥٦٧٨', '20'), '201012345678');
  assert.equal(normalizePhone('+447911123456', '20'), '447911123456');
  assert.equal(normalizePhone('123', '20'), null);
  assert.equal(normalizePhone('abc', '20'), null);
  assert.equal(normalizePhone('', '20'), null);
  assert.equal(normalizePhone('+1234567890123456', '20'), null);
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
