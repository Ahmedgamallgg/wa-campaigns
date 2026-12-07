import crypto from 'node:crypto';

const env = process.env;
const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);

export const config = {
  port: int(env.PORT, 3000),
  adminPassword: env.ADMIN_PASSWORD || '',
  sessionSecret: env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  openwaUrl: (env.OPENWA_URL || 'http://openwa:2785').replace(/\/+$/, ''),
  openwaApiKey: env.OPENWA_API_KEY || '',
  tz: env.TZ || 'Africa/Cairo',
  defaultCountryCode: (env.DEFAULT_COUNTRY_CODE || '20').replace(/\D/g, ''),
  webhookToken: env.WEBHOOK_TOKEN || '',
  maxAttempts: int(env.MAX_ATTEMPTS, 3),
  sessionFailureTrip: int(env.SESSION_FAILURE_TRIP, 5),
  sessionTripMinutes: int(env.SESSION_TRIP_MINUTES, 30),
  maxUploadMb: int(env.MAX_UPLOAD_MB, 64),
  dataDir: env.DATA_DIR || './data',
  workerTickMs: int(env.WORKER_TICK_MS, 1000),
};

export function configWarnings() {
  const w = [];
  if (!config.adminPassword) w.push('ADMIN_PASSWORD is empty: all logins will be refused');
  if (!env.SESSION_SECRET) w.push('SESSION_SECRET not set: logins reset on restart');
  if (!config.openwaApiKey) w.push('OPENWA_API_KEY not set');
  if (!config.webhookToken) w.push('WEBHOOK_TOKEN not set: STOP webhook disabled');
  return w;
}
