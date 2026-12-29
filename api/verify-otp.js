/**
 * POST /api/verify-otp
 * Body: { mobile: "9876543210", otp: "123456" }
 *
 * Checks the OTP stored in Upstash Redis. Deletes it on success (one-time use).
 * With check_gbp: true, also says whether this mobile already filled the GBP
 * form (one Zoho CRM search), as gbp_done plus name/email for prefill.
 * With want_booking: true (the /move page), also returns the mobile's next
 * upcoming consultation as booking: { date, iso, time, service_id } or null.
 */
import { getRedis } from './_redis.js';
import { clearSlowOtp } from './_slow-otp.js';
import { alertDatabaseDown } from './_alert.js';
import { findGbpLead } from './zoho/_crm.js';
import { findLiveBooking } from './zoho/_dupes.js';

const GBP_CHECK_TIMEOUT_MS = 2500;
const VERIFIED_TTL_S = 7200; // how long a verified mobile may reschedule for

// "17:15:00" or "05:15 PM" -> "5:15 PM"
function prettyTime(entry) {
  const t = String(entry.time24 || entry.slot || '');
  const m = /^(\d{1,2}):(\d{2})/.exec(t);
  if (!m) return String(entry.slot || '');
  if (/am|pm/i.test(t)) return t.replace(/^0/, '').toUpperCase();
  const h = Number(m[1]);
  return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
}
function describeBooking(b) {
  return { date: b.date, iso: b.iso, time: prettyTime(b), service_id: b.service_id || null };
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

export default async function handler(req, res) {
  setCors(res);

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const body = req.body || {};
  const { mobile, otp } = body;
  const countryCode = String(body.country_code || '91').replace(/\D/g, '') || '91';

  if (!mobile || !otp || !/^\d{6,15}$/.test(String(mobile)) || !/^\d{6}$/.test(String(otp)) || !/^\d{1,4}$/.test(countryCode)) {
    return res.status(400).json({ valid: false, error: 'Missing or invalid mobile/otp' });
  }
  const fullNumber = `${countryCode}${mobile}`;

  let redis;
  try {
    redis = getRedis();
  } catch (err) {
    console.error('[verify-otp] redis init error:', err.message);
    return res.status(500).json({ valid: false, error: 'Service unavailable. Please try again.' });
  }

  /* ── Track wrong attempts to prevent brute force ── */
  let attempts;
  try {
    const attemptsKey = `verify_attempts:${fullNumber}`;
    attempts = await redis.incr(attemptsKey);
    if (attempts === 1) await redis.expire(attemptsKey, 600);
  } catch (err) {
    console.error('[verify-otp] redis op error:', err.message);
    await alertDatabaseDown('verify OTP', err);
    return res.status(500).json({ valid: false, error: 'Service unavailable. Please try again.' });
  }

  if (attempts > 5) {
    return res.status(429).json({ valid: false, error: 'Too many incorrect attempts. Request a new OTP.' });
  }

  /* ── Fetch stored OTP ── */
  let stored;
  try {
    stored = await redis.get(`otp:${fullNumber}`);
  } catch (err) {
    console.error('[verify-otp] redis get error:', err.message);
    return res.status(500).json({ valid: false, error: 'Service unavailable. Please try again.' });
  }

  if (!stored) {
    return res.status(400).json({ valid: false, error: 'OTP expired. Please request a new one.' });
  }

  if (String(stored) !== String(otp)) {
    return res.status(400).json({ valid: false, error: 'Incorrect OTP' });
  }

  /* ── Valid — delete OTP so it can't be reused ── */
  try {
    await redis.del(`otp:${fullNumber}`);
    await redis.del(`verify_attempts:${fullNumber}`);
    // Proof that whoever is on this page owns the number. Rescheduling an
    // existing appointment needs it, so a stranger who knows someone's mobile
    // cannot move their consultation. Bookings do not depend on it.
    await redis.set(`otp_ok:${fullNumber}`, '1', { ex: VERIFIED_TTL_S });
    await clearSlowOtp(redis, fullNumber);
  } catch (err) {
    console.error('[verify-otp] redis cleanup error:', err.message);
  }

  // Already filled the GBP form? Lets a plain link skip the corpus step. Only
  // asked for after the OTP proves the number, so name/email go to its owner.
  // Never holds up verification: any error or a slow Zoho means "not known".
  // The /move page: show the consultation they are about to move. Only after
  // the code proves the number, so a booking is only shown to its owner.
  if (body.want_booking) {
    const b = await findLiveBooking(countryCode, mobile).catch(() => null);
    return res.status(200).json({ valid: true, booking: b ? describeBooking(b) : null });
  }

  if (body.check_gbp) {
    const gbp = await Promise.race([
      findGbpLead(countryCode, mobile).catch(() => null),
      new Promise(resolve => setTimeout(() => resolve(null), GBP_CHECK_TIMEOUT_MS))
    ]);
    if (gbp?.gbpDone) {
      return res.status(200).json({ valid: true, gbp_done: true, name: gbp.name, email: gbp.email });
    }
  }

  return res.status(200).json({ valid: true });
}
