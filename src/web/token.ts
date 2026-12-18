// Signed links to the mapping page. The bot hands a member their link
// (e.g. from a /sheet command); the link proves who they are for 24 hours.
import { createHmac, timingSafeEqual } from 'node:crypto';

const DAY_MS = 24 * 60 * 60 * 1000;

function secret(): string {
  const s = process.env.MAPPING_LINK_SECRET;
  if (!s || s.length < 16) throw new Error('MAPPING_LINK_SECRET must be set (16+ characters)');
  return s;
}

function sign(payload: string, key: string): string {
  return createHmac('sha256', key).update(payload).digest('base64url');
}

export function makeToken(memberId: string, now = Date.now(), key = secret()): string {
  const payload = Buffer.from(`${memberId}.${now + DAY_MS}`).toString('base64url');
  return `${payload}.${sign(payload, key)}`;
}

/** Returns the member id, or null if the token is bad or expired. */
export function verifyToken(token: string, now = Date.now(), key = secret()): string | null {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const good = Buffer.from(sign(payload, key));
  const given = Buffer.from(sig);
  if (good.length !== given.length || !timingSafeEqual(good, given)) return null;
  const [memberId, exp] = Buffer.from(payload, 'base64url').toString().split('.');
  if (!memberId || !exp || Number(exp) < now) return null;
  return memberId;
}

/** Full link for a member, for the bot to send privately (ephemeral reply). */
export function mappingLink(memberId: string): string {
  const base = (process.env.PUBLIC_URL ?? `http://localhost:${process.env.WEB_PORT ?? 3000}`).replace(/\/$/, '');
  return `${base}/map?t=${makeToken(memberId)}`;
}
