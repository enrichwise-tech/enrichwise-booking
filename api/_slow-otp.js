/**
 * Login codes that WhatsApp (WATI) was slow to accept.
 *
 * Added 28-Dec-26. When WATI does not answer within send-otp's time limit the
 * code is already saved, and the WhatsApp often arrives late, so the visitor
 * is taken to the code screen anyway (with the email option) instead of being
 * shown an error. No alert goes out at that moment. Instead the number is
 * noted here:
 *   - if the visitor gets in (verify-otp succeeds), the note is removed and
 *     nobody is alerted;
 *   - if they have not got in after SLOW_OTP_GRACE_MS, one alert names them,
 *     so the team only follows up with people who were really stuck.
 *
 * The check for overdue notes runs whenever someone asks for or checks a code,
 * and once a day from the nightly reconcile job, so a quiet night still gets
 * reported the next morning. Each note is alerted at most once: whoever
 * removes it from the set sends its alert.
 */
import { sendAlert } from './_alert.js';

export const SLOW_OTP_KEY = 'otp_slow';
export const SLOW_OTP_GRACE_MS = 15 * 60 * 1000;

const istTime = ms => new Date(ms + 19800000).toISOString().slice(11, 16) + ' IST';

export async function noteSlowOtp(redis, fullNumber, now = Date.now()) {
  await redis.zadd(SLOW_OTP_KEY, { score: now, member: fullNumber });
}

export async function clearSlowOtp(redis, fullNumber) {
  await redis.zrem(SLOW_OTP_KEY, fullNumber);
}

// Alerts everyone whose slow code is older than the grace period and who has
// not got in. Returns the numbers alerted. Never throws.
export async function reportStuckOtps(redis, now = Date.now()) {
  try {
    const due = await redis.zrange(SLOW_OTP_KEY, 0, now - SLOW_OTP_GRACE_MS, { byScore: true, withScores: true });
    if (!Array.isArray(due) || !due.length) return [];
    const stuck = [];
    for (let i = 0; i < due.length; i += 2) {
      const num = String(due[i]);
      const at = Number(due[i + 1]);
      // Only the caller that actually removes the note reports it.
      if (await redis.zrem(SLOW_OTP_KEY, num)) stuck.push({ num, at });
    }
    if (!stuck.length) return [];
    const details = {};
    stuck.forEach((s, i) => {
      details[stuck.length > 1 ? `client ${i + 1}` : 'mobile'] = `+${s.num} (WhatsApp slow at ${istTime(s.at)})`;
    });
    details.effect = 'Did not get in within 15 minutes - may need a call';
    await sendAlert('Login code: client did not get in', details).catch(() => {});
    return stuck.map(s => s.num);
  } catch (err) {
    console.warn('[slow-otp] report failed:', err.message);
    return [];
  }
}
