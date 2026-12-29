/**
 * POST /api/zoho/book
 *
 * Creates an appointment in Zoho Bookings.
 *
 * Body:
 *   {
 *     track: "instant" | "callback",
 *     date:  "16-Apr-2026",
 *     slot:  "4:30 PM",
 *     name:  "Manish Sharma",
 *     email: "manish@example.com",
 *     mobile:"9876543210",
 *     corpus:"₹1 Cr – ₹5 Cr"
 *   }
 *
 * No staff_id is sent. Zoho auto-assigns a free staff from the service's
 * pool, verified 2026-04-24 with a test booking. This avoids
 * the per-staff retry loop that previously masked the real error when all
 * staff in our local pool happened to mismatch Zoho's actual schedule.
 *
 * Zoho requires from_time in "dd-MMM-yyyy HH:mm:ss" 24-hour format.
 */
import { zohoGet, zohoPost } from './_client.js';
import { flushZohoUsage } from './_usage.js';
import { sendAlert } from '../_alert.js';
import { getRedis } from '../_redis.js';
import { isBlockedDate } from './_blocked-dates.js';
import { checkCap, clearCountCache } from './_caps.js';
import { findLiveBooking, forgetBookingFor, lockBooking, rememberBooking, updateBookingTime } from './_dupes.js';
import { cancelBooking } from './_clashes.js';

const DEFAULT_INSTANT_SVC   = '279048000000733018'; // Private consultation (Online) — 6 staff
const DEFAULT_PRIORITY_SVC  = '279048000001524162'; // Priority Diagnostic Call — 2 staff, 3-day rolling
// The Zoho service IDs the app is allowed to route bookings to. Frontend picks
// which one per slot (tagged in slots.js) and passes service_id in the POST.
// Anything not in this allowlist falls back to the default instant service.
function getAllowedServiceIds() {
  return [
    (process.env.ZOHO_INSTANT_SERVICE_ID  || DEFAULT_INSTANT_SVC ).trim(),
    (process.env.ZOHO_PRIORITY_SERVICE_ID || DEFAULT_PRIORITY_SVC).trim(),
    (process.env.ZOHO_CALLBACK_SERVICE_ID || DEFAULT_CALLBACK_SVC).trim()
  ].filter(Boolean);
}
const DEFAULT_CALLBACK_SVC = '279048000000841186'; // unused
const TIME_ZONE            = 'Asia/Calcutta';

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function pad2(n) { return String(n).padStart(2, '0'); }

// "4:30 PM" -> "16:30:00"
function to24Hour(slot) {
  const m = String(slot).trim().match(/^(\d{1,2}):(\d{2})\s?(AM|PM)?$/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const mer = (m[3] || '').toUpperCase();
  if (mer === 'PM' && h < 12) h += 12;
  if (mer === 'AM' && h === 12) h = 0;
  return `${pad2(h)}:${pad2(min)}:00`;
}

/**
 * Move the consultation this mobile already has to the time they just picked.
 *
 * Only reachable for a mobile that passed an OTP in the last two hours, so
 * someone who merely knows a client's number cannot move their appointment.
 * The booking id is never taken from the request: it is read from the index
 * for that mobile, so a request can only ever move that person's own booking.
 *
 * Zoho keeps the same consultation and consultant unless we name a new one,
 * so if the current consultant is busy at the new time we try the ones this
 * slot is offered by before giving up.
 */
async function handleReschedule(res, { countryCode, mobile, date, slot, time24, staffIds, targetServiceId }) {
  const fullNumber = `${countryCode}${mobile}`;

  let verified = false;
  try {
    verified = !!(await getRedis().get(`otp_ok:${fullNumber}`));
  } catch (err) {
    console.warn('[zoho/book] could not check verification:', err.message);
  }
  if (!verified) {
    return res.status(403).json({ error: 'Please confirm your mobile number again before changing your consultation.' });
  }

  // Checked against Zoho now, so bookings the team made or moved today count.
  const existing = await findLiveBooking(countryCode, mobile);
  if (!existing || !existing.booking_id) {
    return res.status(409).json({ error: 'We could not find your existing consultation. Please refresh the page and try again.' });
  }
  if (existing.date === date && existing.time24 === time24) {
    return res.status(409).json({ error: 'That is the time you already have. Pick a different one to move it.' });
  }

  // The time they picked belongs to the other consultation: Zoho cannot move a
  // booking between consultations, so book the new one and cancel the old.
  if (targetServiceId && existing.service_id && targetServiceId !== existing.service_id
      && getAllowedServiceIds().includes(targetServiceId)) {
    return moveAcross(res, { countryCode, mobile, date, slot, time24, existing, targetServiceId });
  }

  // The day could be full for that consultation even though the slot shows.
  if (existing.service_id) {
    const cap = await checkCap(existing.service_id, date, { fresh: true });
    if (cap.atCap) {
      return res.status(409).json({ error: 'That day is full for your consultation. Please pick another day.' });
    }
  }

  const bookingId = `#${String(existing.booking_id).replace(/^#/, '')}`;
  const attempts = [null, ...staffIds.slice(0, 3)];
  let lastMessage = '';
  for (const staffId of attempts) {
    const form = { booking_id: bookingId, start_time: `${date} ${time24}` };
    if (staffId) form.staff_id = staffId;
    let r;
    try {
      r = await zohoPost('/bookings/v1/json/rescheduleappointment', form);
    } catch (err) {
      console.error('[zoho/book] reschedule crashed:', err.message);
      sendAlert('Reschedule crashed', { booking_id: bookingId, date, slot, error: err.message }).catch(() => {});
      return res.status(500).json({ error: 'We could not change your consultation just now. Please try again.' });
    }
    const rv = r.data?.response?.returnvalue || {};
    const outerStatus = r.data?.response?.status;
    if (r.ok && outerStatus === 'success' && rv.booking_id) {
      await updateBookingTime(countryCode, mobile, String(existing.booking_id).replace(/^#/, ''), {
        date, slot, time24, service_id: existing.service_id
      });
      // Both days changed, so clear what the calendar has cached for each.
      try {
        const redis = getRedis();
        const jobs = [];
        for (const d of new Set([date, existing.date])) {
          for (const id of getAllowedServiceIds()) jobs.push(redis.del(`zoho:slots:${id}:${d}`));
          if (existing.service_id) jobs.push(clearCountCache(existing.service_id, d));
        }
        await Promise.allSettled(jobs);
      } catch {}
      console.log('[zoho/book] rescheduled', bookingId, 'to', date, time24);
      return res.status(200).json({
        ok: true,
        rescheduled: true,
        booking_id: rv.booking_id || bookingId,
        staff_name: rv.staff_name || null,
        previous: { date: existing.date, slot: existing.slot }
      });
    }
    lastMessage = rv.message || r.data?.response?.message || '';
    console.log('[zoho/book] reschedule attempt failed', staffId || '(same consultant)', lastMessage);
  }

  return res.status(409).json({
    error: 'Your consultant is not free at that time. Please pick a different time.',
    zoho_message: lastMessage || undefined
  });
}

/**
 * Move a booking into the OTHER consultation (added 29-Dec-26 with /move).
 * Books the new time first with the same client details and answers, then
 * cancels the old booking, so the client is never left with nothing. If the
 * cancel fails they briefly have two: the team is alerted to cancel the old.
 */
async function moveAcross(res, { countryCode, mobile, date, slot, time24, existing, targetServiceId }) {
  const oldId = `#${String(existing.booking_id).replace(/^#/, '')}`;
  const cap = await checkCap(targetServiceId, date, { fresh: true });
  if (cap.atCap) {
    return res.status(409).json({ error: 'These slots are not available any more. Please pick another date.' });
  }

  let old;
  try {
    const g = await zohoGet('/bookings/v1/json/getappointment', { booking_id: oldId });
    old = g.data?.response?.returnvalue;
  } catch {}
  if (!old || !old.customer_name) {
    return res.status(409).json({ error: 'We could not change your consultation just now. Please try again.' });
  }

  const more = (old.customer_more_info && typeof old.customer_more_info === 'object') ? old.customer_more_info : {};
  const additional = {};
  for (const [k, v] of Object.entries(more)) if (v !== null && v !== undefined && String(v).trim()) additional[k] = String(v);
  const customer = { name: old.customer_name, phone_number: old.customer_contact_no || `+${countryCode}${mobile}` };
  if (old.customer_email) customer.email = old.customer_email;
  const notes = [String(old.notes || '').trim(), `Moved from ${oldId}`].filter(Boolean).join(' | ');

  let r;
  try {
    r = await zohoPost('/bookings/v1/json/appointment', {
      service_id: targetServiceId,
      from_time: `${date} ${time24}`,
      customer_details: JSON.stringify(customer),
      additional_fields: JSON.stringify(additional),
      time_zone: TIME_ZONE,
      notes
    });
  } catch (err) {
    sendAlert('Move crashed', { booking_id: oldId, date, slot, error: err.message }).catch(() => {});
    return res.status(500).json({ error: 'We could not change your consultation just now. Please try again.' });
  }
  const rv = r.data?.response?.returnvalue || {};
  const msg = rv.message || '';
  if (!r.ok || rv.status === 'failure' || !rv.booking_id || /mandatory|invalid|error|not available|busy|unavailable/i.test(msg)) {
    console.log('[zoho/book] move across failed', oldId, msg);
    return res.status(409).json({ error: 'That time is not available any more. Please pick a different time.', zoho_message: msg || undefined });
  }
  const newId = String(rv.booking_id).replace(/^#/, '');

  const cancelled = await cancelBooking(oldId).catch(err => ({ ok: false, message: err.message }));
  if (!cancelled.ok) {
    sendAlert('Move: old booking NOT cancelled', {
      mobile: `+${countryCode}${mobile}`, old_booking: oldId, new_booking: `#${newId}`,
      effect: 'Client has two bookings - cancel the old one in Zoho', zoho_message: cancelled.message || ''
    }).catch(() => {});
  }

  await rememberBooking(countryCode, mobile, { date, slot, time24, booking_id: newId, service_id: targetServiceId });
  if (cancelled.ok) await forgetBookingFor(countryCode, mobile, oldId);
  try {
    const redis = getRedis();
    const jobs = [];
    for (const d of new Set([date, existing.date])) {
      for (const id of getAllowedServiceIds()) jobs.push(redis.del(`zoho:slots:${id}:${d}`));
    }
    jobs.push(clearCountCache(targetServiceId, date));
    if (existing.service_id) jobs.push(clearCountCache(existing.service_id, existing.date));
    await Promise.allSettled(jobs);
  } catch {}

  console.log('[zoho/book] moved across', oldId, '->', `#${newId}`, date, time24);
  return res.status(200).json({
    ok: true, rescheduled: true, moved_across: true,
    booking_id: `#${newId}`, staff_name: rv.staff_name || null,
    previous: { date: existing.date, slot: existing.slot }
  });
}

async function handleRequest(req, res, ctx) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const body = req.body || {};
  const { track, date, slot, name, email, mobile, corpus, topics, mode, platform, query } = body;
  const requestedServiceId = body.service_id ? String(body.service_id).trim() : '';
  const countryCode = String(body.country_code || '91').replace(/\D/g, '') || '91';

  console.log('[zoho/book] request:', { track, date, slot, name, email, mobile, country_code: countryCode, topics, mode, platform, queryPresent: !!query, requestedServiceId, bodyKeys: Object.keys(body) });

  if (!track || !['instant', 'callback'].includes(track)) {
    return res.status(400).json({ error: 'Invalid track' });
  }
  // Moving an existing consultation (the /move page or "Move my consultation
  // here"): the client's details are already on the booking.
  if (body.action === 'reschedule') {
    if (!date || !slot || !mobile || !/^\d{6,15}$/.test(String(mobile))) {
      return res.status(400).json({ error: 'Missing required fields (date, slot, mobile)' });
    }
    if (isBlockedDate(date)) {
      return res.status(409).json({ error: 'This date is no longer available. Please pick another date.' });
    }
    const t24 = to24Hour(slot);
    if (!t24) return res.status(400).json({ error: `Could not parse slot "${slot}"` });
    const ids = Array.isArray(body.staff_ids) ? body.staff_ids.map(String).filter(Boolean) : [];
    return handleReschedule(res, { countryCode, mobile, date, slot, time24: t24, staffIds: ids, targetServiceId: requestedServiceId });
  }

  if (!date || !slot || !name || !email || !mobile) {
    return res.status(400).json({ error: 'Missing required fields (date, slot, name, email, mobile)' });
  }
  if (!/^\d{6,15}$/.test(String(mobile))) {
    return res.status(400).json({ error: 'Invalid mobile number' });
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: 'Invalid email' });
  }

  // Closed on the website (see _blocked-dates.js). Catches pages loaded
  // before the date was closed. No Zoho call and no failure alert.
  if (isBlockedDate(date)) {
    return res.status(409).json({ error: 'This date is no longer available. Please pick another date.' });
  }

  const time24 = to24Hour(slot);
  if (!time24) {
    return res.status(400).json({ error: `Could not parse slot "${slot}"` });
  }

  const staffIds = Array.isArray(body.staff_ids) ? body.staff_ids.map(String).filter(Boolean) : [];

  // Already has a consultation coming up? Zoho's own "Slots per Customer"
  // limit does not apply to bookings made through the API, so the site has to
  // do this itself. The page offers to move that one instead of making a
  // second; there is no way to book two from here.
  {
    // One booking at a time per mobile, so two requests seconds apart cannot
    // both get past the check below. Released in handler().
    const lock = await lockBooking(countryCode, mobile);
    if (lock.busy) {
      return res.status(409).json({ error: 'Your booking is still being confirmed. Please wait a minute and check your messages before trying again.' });
    }
    ctx.release = lock.release;
    // The request we waited for booked this very slot: same booking, same
    // answer, so the customer sees their confirmation rather than an error.
    if (lock.booked && lock.booked.booking_id && lock.booked.date === date && lock.booked.time24 === time24) {
      console.log('[zoho/book] repeat request answered with', lock.booked.booking_id);
      return res.status(200).json({
        ok: true,
        booking_id: `#${lock.booked.booking_id}`,
        service_id: lock.booked.service_id || null,
        repeat: true
      });
    }
    const dup = lock.booked || await findLiveBooking(countryCode, mobile);
    if (dup) {
      console.log('[zoho/book] duplicate stopped for', countryCode + mobile, dup.booking_id, dup.date, dup.slot);
      return res.status(409).json({
        error: `You already have a consultation booked on ${dup.date} at ${dup.slot}.`,
        duplicate: {
          date: dup.date,
          slot: dup.slot,
          booking_id: dup.booking_id || null,
          can_reschedule: !!dup.booking_id
        }
      });
    }
  }

  // Build the list of services to try, in order:
  //  1. The service_id the frontend tagged onto this slot (if valid)
  //  2. The track's default (Wealth for instant, Callback for callback)
  //  3. Every other known instant-track service (so a stale browser cache
  //     that sends no service_id still lands on the RIGHT one — the Priority
  //     Diagnostic slots would otherwise get routed to Wealth and rejected
  //     as "Slot Not Available")
  const allowed = getAllowedServiceIds();
  const trackDefault = track === 'instant'
    ? (process.env.ZOHO_INSTANT_SERVICE_ID  || DEFAULT_INSTANT_SVC)
    : (process.env.ZOHO_CALLBACK_SERVICE_ID || DEFAULT_CALLBACK_SVC);
  const candidateServices = [];
  const push = sid => { if (sid && !candidateServices.includes(sid)) candidateServices.push(sid); };
  if (requestedServiceId && allowed.includes(requestedServiceId)) push(requestedServiceId);
  push(trackDefault);
  if (track === 'instant') {
    // include the other instant-track service as a fallback
    push((process.env.ZOHO_PRIORITY_SERVICE_ID || DEFAULT_PRIORITY_SVC).trim());
    push((process.env.ZOHO_INSTANT_SERVICE_ID  || DEFAULT_INSTANT_SVC ).trim());
  }
  const serviceId = candidateServices[0]; // primary attempt; we'll try others on Slot Not Available

  const topicsArr = Array.isArray(topics) ? topics : (topics ? [topics] : []);

  const customerDetails = {
    name,
    email,
    phone_number: `+${countryCode}${mobile}`
  };

  // Defensive truncation — Zoho's custom text fields have character caps and
  // reject the whole booking when exceeded ("Character limit exceeded"). The
  // platform field's real Zoho cap is below 100 (observed rejection from a
  // 100-char-capped value on 2026-06-18), so we drop to 50 — comfortably
  // under any reasonable field config and still enough for "Zerodha, ICICI
  // Direct, Groww" style answers.
  const truncate = (v, n) => String(v || '').trim().slice(0, n);

  const additionalFields = {
    'I want to discuss': topicsArr.join(', '),
    'Preferred mode': mode || '',
    'Which platform are you currently using for Investments': truncate(platform, 50)
  };
  if (query && String(query).trim()) {
    additionalFields['Please describe your query in brief'] = truncate(query, 500);
  }

  const formBodyBase = {
    from_time: `${date} ${time24}`,
    customer_details: JSON.stringify(customerDetails),
    additional_fields: JSON.stringify(additionalFields),
    time_zone: TIME_ZONE,
    notes: `Corpus: ${corpus || 'not specified'}`
  };

  // Try each candidate service in order. Zoho rejects with "Slot Not
  // Available" if the specific service doesn't offer this exact slot time —
  // so if the primary fails that way, we retry against the other known
  // instant-track service before giving up. This makes the flow resilient
  // to stale frontend caches that didn't tag the slot with service_id.
  let r = null;
  let usedServiceId = null;
  let lastInnerMessage = '';
  let lastData = null;
  for (const sid of candidateServices) {
    // Daily cap, read fresh from Zoho so a page left open can't book past it.
    const capCheck = await checkCap(sid, date, { fresh: true });
    if (capCheck.atCap) {
      console.log('[zoho/book] at daily cap, skipping', sid, date, capCheck.count, '/', capCheck.cap);
      continue;
    }
    usedServiceId = sid;
    const formBody = { ...formBodyBase, service_id: sid };
    console.log('[zoho/book] attempting service', sid, formBody);
    try {
      r = await zohoPost('/bookings/v1/json/appointment', formBody);
    } catch (err) {
      console.error('[zoho/book] exception on', sid, ':', err.message);
      sendAlert('Booking crashed', {
        client: name,
        mobile: `+${countryCode}${mobile}`,
        track,
        date,
        slot,
        error: err.message
      }).catch(() => {});
      return res.status(500).json({ error: err.message });
    }

    console.log('[zoho/book] response for', sid, 'status=', r.status, 'data=', JSON.stringify(r.data).slice(0, 600));

    const rv = r.data?.response?.returnvalue || {};
    const innerStatus = rv.status || r.data?.response?.status;
    const innerMessage = rv.message || '';
    lastInnerMessage = innerMessage;
    lastData = r.data;
    const looksLikeFailure = innerStatus === 'failure' || /mandatory|invalid|error|not available|busy|unavailable/i.test(innerMessage);

    if (r.ok && !looksLikeFailure) {
      // Success — bust the Redis slot cache for THIS date across ALL known
      // services so the next customer viewing the calendar sees fresh
      // availability, not a stale up-to-30s snapshot that still shows this
      // slot as free. Fire-and-forget — cache bust failure never blocks
      // returning success to the customer.
      try {
        const redis = getRedis();
        const dels = allowed.map(id => redis.del(`zoho:slots:${id}:${date}`));
        dels.push(clearCountCache(sid, date));
        await Promise.allSettled(dels);
      } catch {}

      // Remember it so a second attempt on the same mobile is caught.
      await rememberBooking(countryCode, mobile, {
        date,
        slot,
        time24,
        booking_id: (rv.booking_id || '').replace(/^#/, ''),
        service_id: sid
      });

      // Success — populate response with what actually landed
      return res.status(200).json({
        ok: true,
        booking_id: rv.booking_id || rv.id || null,
        staff_id: rv.staff_id || null,
        staff_name: rv.staff_name || null,
        summary_url: rv.summary_url || null,
        service_id: sid,
        raw: rv
      });
    }
    // On "Slot Not Available" / "not available" style errors, try the next
    // service. On other errors (mandatory field, invalid, etc.), fail fast.
    const shouldRetry = /not available|busy|unavailable/i.test(innerMessage);
    if (!shouldRetry) break;
    console.log('[zoho/book] slot not available on', sid, '— trying next candidate');
  }

  // Every consultation is at its cap for this date. Expected, so no failure
  // alert. The wording makes the page refresh its slots (STALE_SLOT_RE).
  if (r === null) {
    return res.status(409).json({ error: 'These slots are not available any more. Please pick another date.' });
  }

  // Exhausted all candidates OR hit a non-retryable error
  sendAlert('Booking failed', {
    client: name,
    mobile: `+${countryCode}${mobile}`,
    track,
    date,
    slot,
    zoho_message: lastInnerMessage || '(no message)'
  }).catch(() => {});

  return res.status(r?.status || 502).json({
    error: lastInnerMessage || 'Booking failed',
    // Debug context — helps diagnose routing bugs from the browser.
    debug: {
      service_id_requested: requestedServiceId || null,
      services_tried: candidateServices,
      last_service_tried: usedServiceId,
      allowed: allowed
    },
    details: lastData
  });
}

// Writes this request's batched Zoho call counts (see _usage.js) before the
// function ends, so none are left waiting in memory.
export default async function handler(req, res) {
  const ctx = {};
  try {
    return await handleRequest(req, res, ctx);
  } finally {
    if (ctx.release) await ctx.release();
    await flushZohoUsage();
  }
}
