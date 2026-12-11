import crypto from 'node:crypto';
import { isSupportedCountry } from 'libphonenumber-js/max';
import { aiProblem } from './ai.js';

const env = process.env;
const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);

export const config = {
  port: int(env.PORT, 3000),
  adminPassword: env.ADMIN_PASSWORD || '',
  sessionSecret: env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  openwaUrl: (env.OPENWA_URL || 'http://openwa:2785').replace(/\/+$/, ''),
  openwaApiKey: env.OPENWA_API_KEY || '',
  tz: env.TZ || 'Africa/Cairo',
  // used only for numbers with no country code when the file itself gives no hint
  defaultCountry: isSupportedCountry((env.DEFAULT_COUNTRY || '').trim().toUpperCase()) ? env.DEFAULT_COUNTRY.trim().toUpperCase() : 'EG',
  webhookToken: env.WEBHOOK_TOKEN || '',
  // where OpenWA can reach this app, e.g. https://sadaa.example.com; lets new numbers get the webhook automatically
  publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
  maxAttempts: int(env.MAX_ATTEMPTS, 3),
  // text sends wait this long for OpenWA; media sends wait three times as long
  sendTimeoutMs: int(env.SEND_TIMEOUT_MS, 60000),
  // WhatsApp lookups per number per day for the pre-start check; a big list is spread over days
  checksPerDay: int(env.CHECKS_PER_DAY, 400),
  sessionFailureTrip: int(env.SESSION_FAILURE_TRIP, 5),
  sessionTripMinutes: int(env.SESSION_TRIP_MINUTES, 30),
  maxUploadMb: int(env.MAX_UPLOAD_MB, 64),
  dataDir: env.DATA_DIR || './data',
  workerTickMs: int(env.WORKER_TICK_MS, 1000),
  // auto-pause: rules judge the last 100 sends once at least `min` are in; percentages are Sadaa's heuristics
  guard: {
    min: int(env.AUTOPAUSE_MIN_SENDS, 50),
    optoutPct: int(env.AUTOPAUSE_OPTOUT_PCT, 2),
    invalidPct: int(env.AUTOPAUSE_INVALID_PCT, 20),
    ackFailPct: int(env.AUTOPAUSE_ACKFAIL_PCT, 10),
  },
};

export function configWarnings() {
  const w = [];
  if (!config.adminPassword) w.push('ADMIN_PASSWORD is empty: all logins will be refused');
  if (!env.SESSION_SECRET) w.push('SESSION_SECRET not set: logins reset on restart');
  if (!config.openwaApiKey) w.push('OPENWA_API_KEY not set');
  if (env.DEFAULT_COUNTRY && config.defaultCountry !== env.DEFAULT_COUNTRY.trim().toUpperCase()) w.push(`DEFAULT_COUNTRY "${env.DEFAULT_COUNTRY}" is not a country code like EG or SA, using EG`);
  if (!config.webhookToken) w.push('WEBHOOK_TOKEN not set: STOP webhook disabled');
  if (aiProblem()) w.push(aiProblem());
  return w;
}
