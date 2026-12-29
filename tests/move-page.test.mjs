// Run: npm install && node tests/move-page.test.mjs
// Simulated Redis and Zoho. Checks the /move page's server side (29-Dec-26):
// the code check returns the current booking, moving needs no details form,
// and a move into the other consultation books first, then cancels the old.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.UPSTASH_REDIS_KV_REST_API_URL = 'http://redis.test';
process.env.UPSTASH_REDIS_KV_REST_API_TOKEN = 'x';
process.env.ZOHO_CLIENT_ID = 'id'; process.env.ZOHO_CLIENT_SECRET = 's'; process.env.ZOHO_REFRESH_TOKEN = 'r';
process.env.PERISKOPE_API_KEY = 'p'; process.env.PERISKOPE_PHONE = '910000000000';
process.env.PERISKOPE_ALERT_CHAT_ID = '120000000000000000@g.us';
console.error = () => {}; console.warn = () => {}; console.log = () => {};

const MAIN = '279048000000733018', SECOND = '279048000001524162';
const store = new Map();
let inZoho = [], created = [], moved = [], cancelled = [], alerts = [];
let createFails = false, cancelFails = false;

function redisCmd([op, ...a]) {
  const O = String(op).toLowerCase();
  if (O === 'get') return store.has(a[0]) ? store.get(a[0]) : null;
  if (O === 'set') { if (a.some(x => String(x).toLowerCase() === 'nx') && store.has(a[0])) return null; store.set(a[0], a[1]); return 'OK'; }
  if (O === 'del') return store.delete(a[0]) ? 1 : 0;
  if (O === 'incr') { const v = Number(store.get(a[0]) || 0) + 1; store.set(a[0], String(v)); return v; }
  if (['expire', 'hincrby', 'setex', 'zrem'].includes(O)) return O === 'zrem' ? 0 : 1;
  throw new Error('cmd ' + op);
}
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const J = (o, st = 200) => new Response(JSON.stringify(o), { status: st });
  if (url.startsWith('http://redis.test')) {
    const body = JSON.parse(init.body);
    const enc = new Headers(init.headers).get('upstash-encoding') === 'base64';
    const wrap = v => (enc && typeof v === 'string' ? Buffer.from(v).toString('base64') : v);
    if (url.endsWith('/pipeline')) return J(body.map(c => ({ result: wrap(redisCmd(c)) })));
    return J({ result: wrap(redisCmd(body)) });
  }
  if (url.startsWith('https://api.periskope.app')) { alerts.push(JSON.parse(init.body).message); return J({}); }
  if (url.includes('/oauth/v2/token')) return J({ access_token: 'tok', expires_in: 3600 });
  if (url.includes('getappointment')) {
    const b = inZoho.find(x => x.booking_id === new URL(url).searchParams.get('booking_id'));
    return J({ response: { status: b ? 'success' : 'failure', returnvalue: b || { message: 'not found' } } });
  }
  if (url.includes('fetchappointment')) {
    const q = JSON.parse(new URL(url).searchParams.get('data'));
    if (q.service_id) return J({ response: { returnvalue: { response: 'No Match Found' } } });
    const live = inZoho.filter(b => b.status === 'upcoming');
    return J({ response: { returnvalue: { response: live.length ? live : 'No Match Found', next_page_available: false } } });
  }
  if (url.includes('rescheduleappointment')) {
    const f = new URLSearchParams(init.body);
    moved.push({ booking_id: f.get('booking_id'), start_time: f.get('start_time') });
    return J({ response: { status: 'success', returnvalue: { booking_id: f.get('booking_id'), staff_name: 'Vicky Singh' } } });
  }
  if (url.includes('updateappointment')) {
    const f = new URLSearchParams(init.body);
    cancelled.push(f.get('booking_id'));
    if (cancelFails) return J({ response: { status: 'failure', returnvalue: { message: 'cannot cancel' } } });
    const b = inZoho.find(x => x.booking_id === f.get('booking_id')); if (b) b.status = 'cancel';
    return J({ response: { status: 'success', returnvalue: { status: 'success' } } });
  }
  if (url.includes('/bookings/v1/json/appointment')) {
    const f = new URLSearchParams(init.body);
    if (createFails) return J({ response: { returnvalue: { status: 'failure', message: 'Slot Not Available' } } });
    created.push({ service_id: f.get('service_id'), from_time: f.get('from_time'),
      customer: JSON.parse(f.get('customer_details')), fields: JSON.parse(f.get('additional_fields')), notes: f.get('notes') });
    return J({ response: { returnvalue: { status: 'success', booking_id: '#EN-90' + created.length, staff_name: 'Amit Halder' } } });
  }
  if (url.includes('/crm/v6/Leads/search')) return new Response(null, { status: 204 });
  throw new Error('unexpected call: ' + url);
};

const book = (await import('../api/zoho/book.js')).default;
const verify = (await import('../api/verify-otp.js')).default;
const dupes = await import('../api/zoho/_dupes.js');
const run = (h, body) => new Promise((resolve, reject) => {
  const out = { setHeader() {}, end() { resolve(out); } };
  out.status = c => { out.code = c; return out; };
  out.json = b => { out.body = b; resolve(out); return out; };
  Promise.resolve(h({ method: 'POST', body }, out)).catch(reject);
});
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const fut = n => { const d = new Date(Date.now() + n * 86400000); return `${String(d.getUTCDate()).padStart(2, '0')}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`; };
const D_OLD = fut(5), D_NEW = fut(8);
let n = 0; const ok = s => console.info(`ok ${++n} ${s}`);
const reset = svc => {
  store.clear(); created = []; moved = []; cancelled = []; alerts = []; createFails = false; cancelFails = false;
  store.set('zoho:access_token', 'tok');
  inZoho = [{ booking_id: '#EN-1', status: 'upcoming', service_id: svc, start_time: `${D_OLD} 17:15:00`,
    customer_name: 'Ravi Client', customer_email: 'r@example.com', customer_contact_no: '+919000000009',
    notes: 'Corpus: 1 Cr - 5 Cr', booked_on: '2026-12-28 16:39:27',
    customer_more_info: { 'I want to discuss': 'Investments, Retirement', 'Preferred mode': 'Normal call', 'Please describe your query in brief': '' } }];
};
const MOVE = { action: 'reschedule', track: 'instant', mobile: '9000000009', country_code: '91' };

// 1. Code check on /move returns their booking (found live in Zoho).
reset(SECOND);
store.set('otp:919000000009', '123456');
let r = await run(verify, { mobile: '9000000009', country_code: '91', otp: '123456', want_booking: true });
assert.equal(r.body.valid, true);
assert.equal(r.body.booking.date, D_OLD);
assert.equal(r.body.booking.time, '5:15 PM');
assert.equal(r.body.booking.service_id, SECOND);
ok('code check returns the current booking');

// 2. No booking: null, page shows "none found".
reset(SECOND); inZoho = [];
store.set('otp:919000000009', '123456');
r = await run(verify, { mobile: '9000000009', country_code: '91', otp: '123456', want_booking: true });
assert.equal(r.body.valid, true); assert.equal(r.body.booking, null);
ok('no booking: booking is null');

// 3. Moving needs the code first.
reset(MAIN);
r = await run(book, { ...MOVE, date: D_NEW, slot: '11:15 AM', service_id: MAIN });
assert.equal(r.code, 403); assert.equal(moved.length + created.length, 0);
ok('move refused without the code check');

// 4. Same consultation: plain reschedule, no name/email needed.
reset(MAIN); store.set('otp_ok:919000000009', '1');
r = await run(book, { ...MOVE, date: D_NEW, slot: '11:15 AM', service_id: MAIN });
assert.equal(r.body.ok, true); assert.equal(r.body.rescheduled, true);
assert.deepEqual(moved, [{ booking_id: '#EN-1', start_time: `${D_NEW} 11:15:00` }]);
assert.equal(created.length, 0); assert.equal(cancelled.length, 0);
ok('same consultation: rescheduled in place, no details form');

// 5. Other consultation: new booking with same client + answers, then old cancelled.
reset(SECOND); store.set('otp_ok:919000000009', '1');
r = await run(book, { ...MOVE, date: D_NEW, slot: '11:15 AM', service_id: MAIN });
assert.equal(r.body.ok, true); assert.equal(r.body.moved_across, true); assert.equal(r.body.booking_id, '#EN-901');
assert.equal(created.length, 1);
assert.equal(created[0].service_id, MAIN);
assert.equal(created[0].from_time, `${D_NEW} 11:15:00`);
assert.deepEqual(created[0].customer, { name: 'Ravi Client', phone_number: '+919000000009', email: 'r@example.com' });
assert.deepEqual(created[0].fields, { 'I want to discuss': 'Investments, Retirement', 'Preferred mode': 'Normal call' });
assert.match(created[0].notes, /Corpus: 1 Cr - 5 Cr \| Moved from #EN-1/);
assert.deepEqual(cancelled, ['#EN-1']);
assert.equal(alerts.length, 0);
const now = await dupes.findUpcomingBooking('91', '9000000009');
assert.equal(now.booking_id, 'EN-901'); assert.equal(now.date, D_NEW);
ok('other consultation: booked new, cancelled old, index points at the new one');

// 6. New booking refused: old one is NOT cancelled.
reset(SECOND); store.set('otp_ok:919000000009', '1'); createFails = true;
r = await run(book, { ...MOVE, date: D_NEW, slot: '11:15 AM', service_id: MAIN });
assert.equal(r.code, 409); assert.equal(cancelled.length, 0);
ok('new time refused: old booking kept');

// 7. Cancel of the old fails: still moved, team alerted to cancel by hand.
reset(SECOND); store.set('otp_ok:919000000009', '1'); cancelFails = true;
r = await run(book, { ...MOVE, date: D_NEW, slot: '11:15 AM', service_id: MAIN });
await new Promise(res => setTimeout(res, 30));
assert.equal(r.body.ok, true);
assert.equal(alerts.length, 1); assert.match(alerts[0], /NOT cancelled/); assert.match(alerts[0], /EN-1/);
ok('old cancel fails: client moved, one alert to cancel the old');

// 8. Page and routing.
const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
assert.match(page, /var MOVE_MODE = \/\^\\\/move\\\/\?\$\/\.test\(window\.location\.pathname\)/);
assert.match(page, /want_booking: true/);
assert.match(page, /state\.rescheduleMode = MOVE_MODE;/);
assert.match(page, /id="sNoBooking"/);
assert.match(page, /onclick="bookInsteadOfMove\(\)"/, 'no-booking button continues without a second code');
assert.match(page, /function bookInsteadOfMove\(\) \{[\s\S]*?MOVE_MODE = false;[\s\S]*?go\('s2'\);/);
assert.doesNotMatch(page, /window\.location\.href='\/'"><span class="btn-text">Book a consultation/);
const vj = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
assert.ok(vj.rewrites.some(x => x.source === '/move' && x.destination === '/'));
ok('page move mode and /move route wired');

console.info('ALL PASSED');
