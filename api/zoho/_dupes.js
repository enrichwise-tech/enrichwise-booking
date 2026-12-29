/**
 * Stops the same person booking twice without meaning to.
 *
 * WHY: Zoho's own "Slots per Customer" limit only applies to bookings made on
 * Zoho's booking page. Bookings this site makes go in through the API and are
 * not counted against it, so the limit never fires for them. On 17-Nov-2026
 * one client held two consultants at 5:15 pm, both booked through this site
 * 34 minutes apart (#EN-13197 / #EN-13198), and Zoho allowed it.
 *
 * HOW: every booking this site makes is remembered in Redis against the
 * mobile number, and the daily reconciler refreshes the whole index from Zoho
 * so bookings made on Zoho's page or by the team are known too. Before
 * creating a booking we look the mobile up. A hit is a warning the customer
 * can click past (confirm_duplicate), never a hard block: two consultations
 * on purpose is legitimate, and this must never be the reason a real booking
 * fails.
 *
 * The index only learns about bookings made in Zoho once a day, so since
 * 18-Dec-2026 findLiveBooking() also asks Zoho when a client confirms:
 * usually one extra Zoho call per booking attempt.
 */
import { getRedis } from '../_redis.js';
import { zohoGet } from './_client.js';

const INDEX_TTL   = 60 * 60 * 24 * 40; // seconds; comfortably past the 18-day booking window
const MAX_ENTRIES = 6;                 // per mobile; newest kept

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

const pad2 = n => String(n).padStart(2, '0');

// Digits-only international number, e.g. "919930997761". Matches how Zoho
// stores customer_contact_no once the "+" is stripped, so the index built
// from Zoho lines up with the one this site writes.
export function mobileKey(countryCode, mobile) {
  const cc    = String(countryCode || '').replace(/\D/g, '');
  const local = String(mobile || '').replace(/\D/g, '');
  const full  = `${cc}${local}`;
  return full.length >= 10 ? full : '';
}

export function mobileKeyFromPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits : '';
}

// "16-Nov-2026" -> "2026-11-16". Returns '' for anything unexpected.
export function bookingsDateToIso(dateStr) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(dateStr || '').trim());
  if (!m) return '';
  const mi = MONTHS.findIndex(x => x.toLowerCase() === m[2].toLowerCase());
  if (mi < 0) return '';
  return `${m[3]}-${pad2(mi + 1)}-${pad2(parseInt(m[1], 10))}`;
}

// Today in IST as YYYY-MM-DD.
export function istTodayIso() {
  const now = new Date();
  const ist = new Date(now.getTime() + (5 * 60 + 30) * 60 * 1000 - now.getTimezoneOffset() * 60 * 1000);
  return `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}`;
}

const indexKey = digits => `booking:mob:${digits}`;

function parseEntries(raw) {
  if (!raw) return [];
  let v = raw;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { return []; }
  }
  return Array.isArray(v) ? v.filter(e => e && e.iso) : [];
}

/**
 * The customer's earliest booking that has not happened yet, or null. Never
 * throws: if Redis is unreadable the booking goes ahead unchecked.
 */
export async function findUpcomingBooking(countryCode, mobile) {
  const digits = mobileKey(countryCode, mobile);
  if (!digits) return null;
  try {
    const entries = parseEntries(await getRedis().get(indexKey(digits)));
    const today = istTodayIso();
    const future = entries.filter(e => e.iso >= today).sort((a, b) => (a.iso + a.time24).localeCompare(b.iso + b.time24));
    return future[0] || null;
  } catch (err) {
    console.warn('[dupes] lookup failed, letting the booking through:', err.message);
    return null;
  }
}

const LIVE_TIMEOUT_MS = 6000; // past this, go with what the index says
const LIVE_PER_PAGE   = 100;
const LIVE_MAX_PAGES  = 3;
const LIVE_LOOKBACK_MS = 26 * 60 * 60 * 1000; // a little over the daily refresh

const MONTH_OF = iso => MONTHS[parseInt(iso.slice(5, 7), 10) - 1];
const toBookingsDate = iso => `${iso.slice(8, 10)}-${MONTH_OF(iso)}-${iso.slice(0, 4)}`;

function entryFromZoho(b) {
  const start = b.start_time || '';
  return {
    iso: bookingsDateToIso(start.slice(0, 11)),
    date: start.slice(0, 11),
    slot: start.slice(12, 17),
    time24: start.slice(12),
    booking_id: (b.booking_id || '').replace(/^#/, ''),
    service_id: b.service_id || ''
  };
}

// "2026-12-18 10:43:05" (IST) -> epoch ms
const bookedOnMs = s => Date.parse(`${String(s || '').replace(' ', 'T')}+05:30`);

/**
 * Look for this mobile among the bookings made in Zoho since the index was
 * last refreshed. Zoho lists the newest bookings first, so this is one call
 * unless more than 100 came in since yesterday.
 */
async function searchZoho(countryCode, mobile) {
  const digits = mobileKey(countryCode, mobile);
  const local  = String(mobile || '').replace(/\D/g, '');
  const indian = String(countryCode) === '91' && local.length === 10;
  const today  = istTodayIso();
  const until  = new Date(Date.parse(`${today}T00:00:00Z`) + 40 * 86400000).toISOString().slice(0, 10);
  const found = [];
  for (let page = 1; page <= LIVE_MAX_PAGES; page++) {
    const r = await zohoGet('/bookings/v1/json/fetchappointment', {
      data: JSON.stringify({
        from_time: `${toBookingsDate(today)} 00:00:00`,
        to_time: `${toBookingsDate(until)} 23:59:59`,
        status: 'upcoming',
        per_page: LIVE_PER_PAGE,
        page
      })
    });
    const rv = r.data?.response?.returnvalue;
    if (!r.ok || !rv) throw new Error(`fetchappointment failed: status ${r.status}`);
    if (!Array.isArray(rv.response)) break; // "No Match Found"
    for (const b of rv.response) {
      if (/cancel/i.test(b.status || '')) continue;
      const phone = mobileKeyFromPhone(b.customer_contact_no);
      // Staff sometimes type an Indian mobile without the 91.
      if (phone !== digits && !(indian && phone === local)) continue;
      const entry = entryFromZoho(b);
      if (entry.iso && entry.iso >= today) found.push(entry);
    }
    if (found.length || !rv.next_page_available) break;
    const oldest = Math.min(...rv.response.map(b => bookedOnMs(b.booked_on)));
    if (!(oldest > Date.now() - LIVE_LOOKBACK_MS)) break;
  }
  return found.sort((a, b) => (a.iso + a.time24).localeCompare(b.iso + b.time24))[0] || null;
}

async function forgetBooking(digits, bookingId) {
  const redis = getRedis();
  const left = parseEntries(await redis.get(indexKey(digits))).filter(e => e.booking_id !== bookingId);
  if (left.length) await redis.set(indexKey(digits), JSON.stringify(left), { ex: INDEX_TTL });
  else await redis.del(indexKey(digits));
}

// Drop one booking from a mobile's entries (used after a move cancels it).
export async function forgetBookingFor(countryCode, mobile, bookingId) {
  const digits = mobileKey(countryCode, mobile);
  if (!digits || !bookingId) return;
  try { await forgetBooking(digits, String(bookingId).replace(/^#/, '')); } catch {}
}

async function liveLookup(countryCode, mobile) {
  const digits = mobileKey(countryCode, mobile);
  for (let i = 0; i < MAX_ENTRIES; i++) {
    const known = await findUpcomingBooking(countryCode, mobile);
    if (!known) break;
    if (!known.booking_id) return known;
    // Still on? It may have been cancelled or moved in Zoho since.
    const r = await zohoGet('/bookings/v1/json/getappointment', { booking_id: `#${known.booking_id}` });
    const b = r.data?.response?.returnvalue;
    if (!r.ok || !b?.status || !b.start_time) return known;
    const now = entryFromZoho(b);
    if (/cancel/i.test(b.status) || (now.iso && now.iso < istTodayIso())) {
      await forgetBooking(digits, known.booking_id);
      continue;
    }
    if (now.iso && (now.iso !== known.iso || now.time24.slice(0, 5) !== known.time24.slice(0, 5))) {
      await updateBookingTime(countryCode, mobile, known.booking_id, now);
      return now;
    }
    return known;
  }
  const found = await searchZoho(countryCode, mobile);
  if (found) await rememberBooking(countryCode, mobile, found); // so "Move my consultation" finds it
  return found;
}

/**
 * Like findUpcomingBooking, but checked against Zoho at this moment. Never
 * throws and never waits long: if Zoho is slow or down, the index decides.
 */
export async function findLiveBooking(countryCode, mobile) {
  if (!mobileKey(countryCode, mobile)) return null;
  let timer;
  try {
    return await Promise.race([
      liveLookup(countryCode, mobile),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Zoho took too long')), LIVE_TIMEOUT_MS); })
    ]);
  } catch (err) {
    console.warn('[dupes] live check failed, using the index:', err.message);
    return findUpcomingBooking(countryCode, mobile);
  } finally {
    clearTimeout(timer);
  }
}

const LOCK_TTL     = 90;   // seconds; frees itself if a request dies midway
const WAIT_STEP_MS = 700;
const WAIT_STEPS   = 20;   // about 14 seconds

const lockKey = digits => `booking:lock:${digits}`;

/**
 * Let only one booking per mobile run at a time.
 *
 * WHY: a booking is only remembered once Zoho confirms it, which takes a few
 * seconds. On 17-Dec-2026 two requests for one mobile arrived 4 seconds apart,
 * neither saw the other, and the client got two consultants at the same time
 * (#EN-15487 / #EN-15488).
 *
 * Returns one of:
 *   { release }      go ahead; call release() when finished
 *   { booked }       the other request finished and made this booking
 *   { busy: true }   the other request is still running after the wait
 * Never throws: if Redis is unreadable the booking goes ahead unguarded.
 */
export async function lockBooking(countryCode, mobile) {
  const open = { release: async () => {} };
  const digits = mobileKey(countryCode, mobile);
  if (!digits) return open;
  const key = lockKey(digits);
  const token = `t-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const mine = {
    release: async () => {
      try {
        const redis = getRedis();
        if (await redis.get(key) === token) await redis.del(key);
      } catch (err) {
        console.warn('[dupes] lock release failed, it will expire:', err.message);
      }
    }
  };
  try {
    const redis = getRedis();
    for (let i = 0; i <= WAIT_STEPS; i++) {
      if (await redis.set(key, token, { nx: true, ex: LOCK_TTL })) {
        if (i === 0) return mine;
        // We waited, and the other request has finished. Did it book?
        const booked = await findUpcomingBooking(countryCode, mobile);
        if (!booked) return mine;
        await mine.release();
        return { booked };
      }
      // The client library can resend a SET whose reply was lost, so a
      // refused SET may be refusing our own lock.
      if (i === 0 && await redis.get(key) === token) return mine;
      if (i < WAIT_STEPS) await new Promise(r => setTimeout(r, WAIT_STEP_MS));
    }
    return { busy: true };
  } catch (err) {
    console.warn('[dupes] lock failed, letting the booking through:', err.message);
    return open;
  }
}

/** Remember a booking this site just made. Never throws. */
export async function rememberBooking(countryCode, mobile, entry) {
  const digits = mobileKey(countryCode, mobile);
  if (!digits) return;
  const iso = bookingsDateToIso(entry.date);
  if (!iso) return;
  try {
    const redis = getRedis();
    const key = indexKey(digits);
    const entries = parseEntries(await redis.get(key))
      .filter(e => e.iso >= istTodayIso() && e.booking_id !== entry.booking_id);
    entries.push({
      iso,
      date: entry.date,
      slot: entry.slot || '',
      time24: entry.time24 || '',
      booking_id: entry.booking_id || '',
      service_id: entry.service_id || ''
    });
    await redis.set(key, JSON.stringify(entries.slice(-MAX_ENTRIES)), { ex: INDEX_TTL });
  } catch (err) {
    console.warn('[dupes] could not record the booking:', err.message);
  }
}

/**
 * Move an entry to a new time after a reschedule, so the warning shows the
 * booking where it actually is now. Never throws.
 */
export async function updateBookingTime(countryCode, mobile, bookingId, entry) {
  const digits = mobileKey(countryCode, mobile);
  const iso = bookingsDateToIso(entry.date);
  if (!digits || !iso) return;
  try {
    const redis = getRedis();
    const key = indexKey(digits);
    const entries = parseEntries(await redis.get(key)).filter(e => e.booking_id !== bookingId);
    entries.push({
      iso,
      date: entry.date,
      slot: entry.slot || '',
      time24: entry.time24 || '',
      booking_id: bookingId,
      service_id: entry.service_id || ''
    });
    await redis.set(key, JSON.stringify(entries.slice(-MAX_ENTRIES)), { ex: INDEX_TTL });
  } catch (err) {
    console.warn('[dupes] could not update the booking:', err.message);
  }
}

/**
 * Rebuild the whole index from a list of Zoho bookings (the daily reconciler
 * already holds them). This is what makes bookings made on Zoho's own page,
 * or by the team inside Zoho, visible to the check. Cancelled bookings are
 * dropped, so a cancel-and-rebook clears itself within a day.
 * Returns how many mobiles were written.
 */
export async function rebuildDuplicateIndex(bookings) {
  const today = istTodayIso();
  const byMobile = new Map();
  for (const b of bookings || []) {
    if (/cancel/i.test(b.status || '')) continue;
    const digits = mobileKeyFromPhone(b.customer_contact_no);
    if (!digits) continue;
    const iso = bookingsDateToIso((b.start_time || '').slice(0, 11));
    if (!iso || iso < today) continue;
    const time24 = (b.start_time || '').slice(12, 17);
    if (!byMobile.has(digits)) byMobile.set(digits, []);
    byMobile.get(digits).push({
      iso,
      date: (b.start_time || '').slice(0, 11),
      slot: time24,
      time24,
      booking_id: (b.booking_id || '').replace(/^#/, ''),
      service_id: b.service_id || ''
    });
  }
  if (!byMobile.size) return 0;
  const redis = getRedis();
  let written = 0;
  const all = [...byMobile.entries()];
  for (let i = 0; i < all.length; i += 50) {
    const pipe = redis.pipeline();
    for (const [digits, entries] of all.slice(i, i + 50)) {
      entries.sort((a, b2) => (a.iso + a.time24).localeCompare(b2.iso + b2.time24));
      pipe.set(indexKey(digits), JSON.stringify(entries.slice(-MAX_ENTRIES)), { ex: INDEX_TTL });
      written++;
    }
    await pipe.exec();
  }
  return written;
}
