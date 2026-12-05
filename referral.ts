/**
 * Referral program ("Invite someone, get 35% off Starter").
 *  - every user has a stable, unique invite code (ref_code)
 *  - a code counts only when a NEW account is created through it (e-mail code or Google sign-in)
 *  - the inviter earns one reward per qualifying signup (rewards stack as a count); a reward unlocks the existing hidden
 *    Starter intro price ($12.99 first month, then $20 = 35% off), first purchase only
 *  - a reward is consumed by the Whop webhook on the paid intro payment, never earlier
 * Anti-abuse (cheap checks only): self / alias e-mails, disposable domains, same IP or device as the inviter,
 * the same IP or device already used for another referral, per-inviter rate limit and lifetime cap.
 * IPs and device ids are stored only as salted hashes. Logs and admin stats show counts, never addresses.
 */
import crypto from 'crypto';

export const REFERRAL_PERCENT = 35;
export const STARTER_PRICE = 20;
export const REFERRAL_PRICE = 12.99; // the reward unlocks the existing hidden Starter intro price (first 30 days, then $20)
export const REF_COOKIE = 'nind_ref';
export const DEVICE_COOKIE = 'nind_dev';

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O/1/I
const CODE_LEN = 8;
const REF_CODE_RE = /^[A-Z0-9]{6,12}$/;
const DAY = 86400000;
export const MAX_REWARDS_PER_DAY = 5;
export const MAX_REWARDS_TOTAL = 100;
const SIGNAL_WINDOW_MS = 30 * DAY;

export type RefReason =
  | 'rewarded' | 'bad_code' | 'self' | 'same_email' | 'duplicate_email' | 'disposable'
  | 'same_ip_as_inviter' | 'same_device_as_inviter' | 'duplicate_ip' | 'duplicate_device'
  | 'rate_limited' | 'cap_reached';

export interface RefUser {
  user_id: string;
  email: string;
  ref_code?: string;
  referred_by?: string;
  ref_rewards_earned?: number;
  ref_rewards_used?: number;
  ref_consumed_keys?: string[];
  ip_hashes?: string[];
  device_hashes?: string[];
}
export interface ReferralRec {
  id: string;
  inviter_id: string;
  invitee_id: string;
  created_at: string;
  status: 'rewarded' | 'rejected';
  reason: RefReason;
  ip_hash?: string;
  device_hash?: string;
}
export interface RefDb {
  users: Record<string, any>;
  referrals?: ReferralRec[];
  referral_salt?: string;
}
export interface Signals { ip?: string; device?: string }

const DISPOSABLE = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org', 'sharklasers.com', 'grr.la', '10minutemail.com',
  '10minutemail.net', 'tempmail.com', 'temp-mail.org', 'tempmail.net', 'tempail.com', 'yopmail.com', 'yopmail.net', 'trashmail.com',
  'trashmail.net', 'getnada.com', 'nada.email', 'dispostable.com', 'maildrop.cc', 'throwawaymail.com', 'fakeinbox.com', 'mintemail.com',
  'moakt.com', 'mohmal.com', 'emailondeck.com', 'mailnesia.com', 'spamgourmet.com', 'tmpmail.org', 'tmpmail.net', 'burnermail.io',
  'discard.email', 'mailcatch.com', 'inboxkitten.com', 'anonaddy.me', 'mail.tm', 'tempr.email', 'fakemail.net', 'emailfake.com',
  'crazymailing.com', 'tmail.ws', 'mytemp.email', 'harakirimail.com', 'tempinbox.com', 'spambox.us', 'mailforspam.com',
]);

export function normalizeRefCode(v: unknown): string | undefined {
  const s = String(v ?? '').trim().toUpperCase();
  return REF_CODE_RE.test(s) ? s : undefined;
}

/** Same mailbox under cosmetic variants: +tags everywhere, dots and googlemail.com at Gmail. */
export function canonicalEmail(email: string): string {
  const e = String(email || '').toLowerCase().trim();
  const at = e.lastIndexOf('@');
  if (at < 1) return e;
  let local = e.slice(0, at);
  let domain = e.slice(at + 1);
  local = local.split('+')[0];
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

export function isDisposableEmail(email: string): boolean {
  const domain = String(email || '').toLowerCase().split('@').pop() || '';
  return DISPOSABLE.has(domain);
}

function salt(db: RefDb): string {
  if (process.env.REFERRAL_SALT) return process.env.REFERRAL_SALT;
  if (!db.referral_salt) db.referral_salt = crypto.randomBytes(16).toString('hex');
  return db.referral_salt;
}
const hashSignal = (db: RefDb, v: string) => crypto.createHash('sha256').update(`${salt(db)}:${v}`).digest('hex').slice(0, 24);

/** Loopback / private / unknown addresses say nothing about who is behind them (local dev, misconfigured proxy). */
export function attributableIp(ip?: string): string | undefined {
  const s = String(ip || '').replace(/^::ffff:/, '').trim();
  if (!s || s === 'ip' || s === '::1' || s === '::' || s === '0.0.0.0') return undefined;
  if (/^127\./.test(s) || /^10\./.test(s) || /^192\.168\./.test(s) || /^169\.254\./.test(s) || /^172\.(1[6-9]|2\d|3[01])\./.test(s)) return undefined;
  if (/^f[cd][0-9a-f]{2}:/i.test(s) || /^fe80:/i.test(s)) return undefined;
  return s;
}

function cleanDevice(d?: string): string | undefined {
  const s = String(d || '').trim();
  return /^[A-Za-z0-9_-]{16,64}$/.test(s) ? s : undefined;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

export function ensureRefCode(db: RefDb, user: RefUser): string {
  if (user.ref_code && normalizeRefCode(user.ref_code)) return user.ref_code;
  const taken = new Set(Object.values(db.users).map((u: any) => u.ref_code).filter(Boolean));
  for (let i = 0; i < 50; i++) {
    const bytes = crypto.randomBytes(CODE_LEN);
    let code = '';
    for (let j = 0; j < CODE_LEN; j++) code += ALPHABET[bytes[j] % ALPHABET.length];
    if (!taken.has(code)) { user.ref_code = code; return code; }
  }
  throw new Error('ref_code_exhausted');
}

export function backfillRefCodes(db: RefDb): number {
  let n = 0;
  for (const u of Object.values(db.users) as RefUser[]) if (!u.ref_code) { ensureRefCode(db, u); n++; }
  return n;
}

export function findInviter(db: RefDb, code: string): RefUser | undefined {
  const c = normalizeRefCode(code);
  if (!c) return undefined;
  return (Object.values(db.users) as RefUser[]).find((u) => u.ref_code === c);
}

function pushCapped(list: string[] | undefined, v: string | undefined, cap = 6): string[] | undefined {
  if (!v) return list;
  const out = (list || []).filter((x) => x !== v);
  out.push(v);
  return out.slice(-cap);
}

/** Remember (hashed) where an account signs up / signs in from, so later signups can be compared with it. */
export function noteSignals(db: RefDb, user: RefUser, s: Signals) {
  const ip = attributableIp(s.ip);
  const dev = cleanDevice(s.device);
  if (ip) user.ip_hashes = pushCapped(user.ip_hashes, hashSignal(db, `ip:${ip}`));
  if (dev) user.device_hashes = pushCapped(user.device_hashes, hashSignal(db, `dev:${dev}`));
}

/**
 * Called once, right after a NEW account was created. Never throws; the signup must not fail because of a referral.
 * Returns the outcome for logs/tests only (the client is not told why a referral did not count).
 */
export function applyReferral(db: RefDb, invitee: RefUser, rawCode: unknown, s: Signals, now = Date.now()): { status: 'rewarded' | 'rejected' | 'none'; reason?: RefReason } {
  const code = normalizeRefCode(rawCode);
  if (!code) return { status: 'none' };
  if (!db.referrals) db.referrals = [];
  const inviter = findInviter(db, code);
  const ip = attributableIp(s.ip);
  const dev = cleanDevice(s.device);
  const ipHash = ip ? hashSignal(db, `ip:${ip}`) : undefined;
  const devHash = dev ? hashSignal(db, `dev:${dev}`) : undefined;
  const reject = (reason: RefReason) => {
    if (inviter) db.referrals!.push({ id: `ref_${crypto.randomBytes(5).toString('hex')}`, inviter_id: inviter.user_id, invitee_id: invitee.user_id, created_at: new Date(now).toISOString(), status: 'rejected', reason, ip_hash: ipHash, device_hash: devHash });
    return { status: 'rejected' as const, reason };
  };
  if (!inviter) return { status: 'rejected', reason: 'bad_code' };
  if (inviter.user_id === invitee.user_id) return reject('self');
  const invCanon = canonicalEmail(inviter.email);
  const newCanon = canonicalEmail(invitee.email);
  if (invCanon && invCanon === newCanon) return reject('same_email');
  const dupAccount = (Object.values(db.users) as RefUser[]).some((u) => u.user_id !== invitee.user_id && canonicalEmail(u.email) === newCanon);
  if (dupAccount) return reject('duplicate_email');
  if (isDisposableEmail(invitee.email)) return reject('disposable');
  if (ipHash && (inviter.ip_hashes || []).includes(ipHash)) return reject('same_ip_as_inviter');
  if (devHash && (inviter.device_hashes || []).includes(devHash)) return reject('same_device_as_inviter');
  const recent = db.referrals.filter((r) => r.status === 'rewarded' && now - Date.parse(r.created_at) < SIGNAL_WINDOW_MS);
  if (ipHash && recent.some((r) => r.ip_hash === ipHash)) return reject('duplicate_ip');
  if (devHash && recent.some((r) => r.device_hash === devHash)) return reject('duplicate_device');
  const mine = db.referrals.filter((r) => r.status === 'rewarded' && r.inviter_id === inviter.user_id);
  if (mine.length >= MAX_REWARDS_TOTAL) return reject('cap_reached');
  if (mine.filter((r) => now - Date.parse(r.created_at) < DAY).length >= MAX_REWARDS_PER_DAY) return reject('rate_limited');

  inviter.ref_rewards_earned = (inviter.ref_rewards_earned || 0) + 1;
  invitee.referred_by = inviter.user_id;
  db.referrals.push({ id: `ref_${crypto.randomBytes(5).toString('hex')}`, inviter_id: inviter.user_id, invitee_id: invitee.user_id, created_at: new Date(now).toISOString(), status: 'rewarded', reason: 'rewarded', ip_hash: ipHash, device_hash: devHash });
  return { status: 'rewarded', reason: 'rewarded' };
}

export const availableRewards = (u?: RefUser) => Math.max(0, (u?.ref_rewards_earned || 0) - (u?.ref_rewards_used || 0));

/**
 * Consume one reward for a paid intro (referral) checkout. `key` identifies the checkout (Whop membership id or the first
 * payment id) so renewals of the same membership, retried webhooks and duplicates never consume a second reward.
 */
export function consumeReward(u: RefUser, key: string): 'consumed' | 'already' | 'none_available' {
  if (!u.ref_consumed_keys) u.ref_consumed_keys = [];
  if (u.ref_consumed_keys.includes(key)) return 'already';
  if (availableRewards(u) < 1) return 'none_available';
  u.ref_rewards_used = (u.ref_rewards_used || 0) + 1;
  u.ref_consumed_keys.push(key);
  return 'consumed';
}

export function publicReferral(db: RefDb, u: RefUser) {
  ensureRefCode(db, u);
  const invited = (db.referrals || []).filter((r) => r.inviter_id === u.user_id && r.status === 'rewarded').length;
  return {
    code: u.ref_code,
    percent: REFERRAL_PERCENT,
    price: REFERRAL_PRICE,
    regular: STARTER_PRICE,
    earned: u.ref_rewards_earned || 0,
    used: u.ref_rewards_used || 0,
    available: availableRewards(u),
    invited,
  };
}

/** Admin stats: counts only. */
export function referralStats(db: RefDb) {
  const refs = db.referrals || [];
  const users = Object.values(db.users) as RefUser[];
  const reasons: Record<string, number> = {};
  for (const r of refs) if (r.status === 'rejected') reasons[r.reason] = (reasons[r.reason] || 0) + 1;
  const earned = users.reduce((n, u) => n + (u.ref_rewards_earned || 0), 0);
  const used = users.reduce((n, u) => n + (u.ref_rewards_used || 0), 0);
  const inviters = new Set(refs.filter((r) => r.status === 'rewarded').map((r) => r.inviter_id));
  const day = Date.now() - DAY;
  return {
    percent: REFERRAL_PERCENT,
    price: REFERRAL_PRICE,
    signups_rewarded: refs.filter((r) => r.status === 'rewarded').length,
    signups_rejected: refs.filter((r) => r.status === 'rejected').length,
    last_24h: refs.filter((r) => Date.parse(r.created_at) >= day && r.status === 'rewarded').length,
    inviters: inviters.size,
    rewards_issued: earned,
    rewards_used: used,
    rewards_open: Math.max(0, earned - used),
    rejected_by_reason: reasons,
  };
}
