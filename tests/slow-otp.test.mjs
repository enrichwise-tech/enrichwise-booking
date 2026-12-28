// Run: npm install && node tests/slow-otp.test.mjs
// Simulated Redis, WATI, Periskope and Zoho. Checks what happens when WATI is
// slow to accept a login code (added 28-Dec-26).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.UPSTASH_REDIS_KV_REST_API_URL = 'http://redis.test';
process.env.UPSTASH_REDIS_KV_REST_API_TOKEN = 'x';
process.env.WATI_API_URL = 'http://wati.test';
process.env.WATI_TEMPLATE_NAME = 'otp';
process.env.WATI_API_TOKEN = 'w';
process.env.PERISKOPE_API_KEY = 'p';
process.env.PERISKOPE_PHONE = '910000000000';
process.env.PERISKOPE_ALERT_CHAT_ID = '120000000000000000@g.us';
console.error = () => {}; console.warn = () => {}; console.log = () => {};

const store = new Map();
const zsets = new Map();
const alerts = [];
let wati = 'ok';

function redisCmd([op, ...a]) {
  const O = String(op).toLowerCase();
  if (O === 'get') return store.has(a[0]) ? store.get(a[0]) : null;
  if (O === 'set') { store.set(a[0], a[1]); return 'OK'; }
  if (O === 'del') return store.delete(a[0]) ? 1 : 0;
  if (O === 'incr') { const v = Number(store.get(a[0]) || 0) + 1; store.set(a[0], String(v)); return v; }
  if (O === 'expire') return 1;
  if (O === 'hincrby') return 1;
  if (O === 'zadd') { const z = zsets.get(a[0]) || new Map(); z.set(String(a[2]), Number(a[1])); zsets.set(a[0], z); return 1; }
  if (O === 'zrem') { const z = zsets.get(a[0]); return z && z.delete(String(a[1])) ? 1 : 0; }
  if (O === 'zrange') {
    const z = zsets.get(a[0]) || new Map();
    const flags = a.slice(3).map(s => String(s).toLowerCase());
    assert.ok(flags.includes('byscore'), 'zrange must be by score');
    const out = [];
    [...z.entries()].filter(([, s]) => s >= Number(a[1]) && s <= Number(a[2])).sort((x, y) => x[1] - y[1])
      .forEach(([m, s]) => { out.push(m); if (flags.includes('withscores')) out.push(String(s)); });
    return out;
  }
  throw new Error('cmd ' + op);
}

globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const J = (o, st = 200) => new Response(JSON.stringify(o), { status: st });
  if (url.startsWith('http://redis.test')) {
    const body = JSON.parse(init.body);
    const enc = new Headers(init.headers).get('upstash-encoding') === 'base64';
    const wrap = v => Array.isArray(v) ? v.map(wrap) : (enc && typeof v === 'string' ? Buffer.from(v).toString('base64') : v);
    if (url.endsWith('/pipeline')) return J(body.map(c => ({ result: wrap(redisCmd(c)) })));
    return J({ result: wrap(redisCmd(body)) });
  }
  if (url.startsWith('http://wati.test')) {
    if (wati === 'timeout') throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    if (wati === 'error') return J({ result: false }, 500);
    return J({ result: true });
  }
  if (url.startsWith('https://api.periskope.app')) { alerts.push(JSON.parse(init.body).message); return J({}); }
  if (url.includes('/crm/v6/Leads/search')) return new Response(null, { status: 204 });
  throw new Error('unexpected fetch ' + url);
};
store.set('zoho:access_token', 'tok');

const sendOtp = (await import('../api/send-otp.js')).default;
const verifyOtp = (await import('../api/verify-otp.js')).default;
const { noteSlowOtp, reportStuckOtps, SLOW_OTP_KEY } = await import('../api/_slow-otp.js');

const call = (handler, body) => new Promise((resolve, reject) => {
  const out = { setHeader() {}, end() { resolve(out); } };
  out.status = c => { out.code = c; return out; };
  out.json = b => { out.body = b; resolve(out); return out; };
  Promise.resolve(handler({ method: 'POST', body }, out)).catch(reject);
});
const settle = () => new Promise(r => setTimeout(r, 30));
const slowSet = () => [...(zsets.get(SLOW_OTP_KEY) || new Map()).keys()];
let n = 0;
const ok = name => console.info(`ok ${++n} ${name}`);
const reset = () => { store.clear(); zsets.clear(); alerts.length = 0; store.set('zoho:access_token', 'tok'); };

// 1. WATI times out: visitor goes on to the code screen, no alert yet, number noted.
reset(); wati = 'timeout';
let r = await call(sendOtp, { mobile: '9876543210', country_code: '91' });
await settle();
assert.equal(r.code, 200);
assert.equal(r.body.success, true);
assert.equal(r.body.slow, true);
assert.ok(store.get('otp:919876543210'), 'code saved so a late WhatsApp still works');
assert.deepEqual(slowSet(), ['919876543210']);
assert.equal(alerts.length, 0, 'no alert at the moment of the slow send');
ok('slow WATI: success+slow, code saved, noted, no alert');

// 2. They get in: note removed, never alerted.
const code = store.get('otp:919876543210');
r = await call(verifyOtp, { mobile: '9876543210', country_code: '91', otp: code });
await settle();
assert.equal(r.body.valid, true);
assert.deepEqual(slowSet(), []);
assert.deepEqual(await reportStuckOtps(await import('../api/_redis.js').then(m => m.getRedis()), Date.now() + 3600e3), []);
assert.equal(alerts.length, 0);
ok('visitor who gets in is never alerted');

// 3. Someone stuck for over 15 minutes is reported once, on the next code request.
reset(); wati = 'ok';
const { getRedis } = await import('../api/_redis.js');
await noteSlowOtp(getRedis(), '919111111111', Date.now() - 16 * 60e3);
await noteSlowOtp(getRedis(), '919222222222', Date.now() - 5 * 60e3);
r = await call(sendOtp, { mobile: '9333333333', country_code: '91' });
await settle();
assert.equal(r.code, 200);
assert.equal(r.body.slow, undefined, 'a normal send is not marked slow');
assert.equal(alerts.length, 1);
assert.match(alerts[0], /did not get in/);
assert.match(alerts[0], /919111111111/);
assert.doesNotMatch(alerts[0], /919222222222/, 'only 5 minutes old: not yet');
assert.deepEqual(slowSet(), ['919222222222']);
await call(sendOtp, { mobile: '9444444444', country_code: '91' });
await settle();
assert.equal(alerts.length, 1, 'the same person is not alerted twice');
ok('stuck over 15 min: one alert, recent ones wait, no repeat');

// 4. A real WATI error still alerts straight away and shows the error.
reset(); wati = 'error';
r = await call(sendOtp, { mobile: '9555555555', country_code: '91' });
await settle();
assert.equal(r.code, 502);
assert.equal(alerts.length, 1);
assert.match(alerts[0], /OTP send failed/);
assert.deepEqual(slowSet(), []);
ok('WATI error: immediate alert, error shown');

// 5. The call site uses the 20-second limit, and the page handles "slow".
const src = readFileSync(new URL('../api/send-otp.js', import.meta.url), 'utf8');
assert.match(src, /WATI_TIMEOUT_MS = 20000/);
assert.match(src, /body: JSON\.stringify\(watiPayload\)\s*\},\s*WATI_TIMEOUT_MS\);/);
const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
assert.match(page, /data\.slow\s*\?\s*'via WhatsApp\. WhatsApp is slow right now/);
const recon = readFileSync(new URL('../api/reconcile-events.js', import.meta.url), 'utf8');
assert.match(recon, /await reportStuckOtps\(getRedis\(\)\)/);
ok('20s limit at the WATI call, page note, nightly catch-up wired');

console.info('ALL PASSED');
