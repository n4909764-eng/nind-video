/**
 * Hidden admin panel + first-party visitor counting.
 *
 * - Served only under ADMIN_PATH (e.g. /_<40 random chars>). Without a valid ADMIN_PATH,
 *   ADMIN_PASSWORD_HASH and ADMIN_TOTP_SECRET in .env the panel does not exist at all.
 * - Anything under the path that is not the panel page/assets/login, and every admin API call
 *   without a valid session, falls through to the normal app handling (same response as any
 *   unknown URL), so nothing hints that the panel exists.
 * - Login: bcrypt password + TOTP (RFC 6238), per-IP + global lockout, constant-time checks,
 *   HttpOnly Secure SameSite=Strict session cookie scoped to the path, short expiry, CSRF token.
 */
import express, { Request, Response, NextFunction, Express } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';

type AnyDb = any;
interface IntroCtl { get: () => any; set: (patch: { enabled?: unknown; limit?: unknown }) => any }
interface RetentionCtl { get: () => any; set: (patch: Record<string, unknown>) => any }
interface Deps { getDb: () => AnyDb; saveDb: () => void; distDir: string; plans: any[]; topups: any[]; intro?: IntroCtl; retention?: RetentionCtl; referral?: { stats: () => any }; openrouterUsage?: () => Promise<any> }

const DAY = 86400000;
const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|curl|wget|python|java\/|go-http|headless|lighthouse|pingdom|uptime|monitor/i;

// ---------------------------------------------------------------- TOTP (RFC 6238, SHA1, 30s, 6 digits)
function base32Decode(s: string): Buffer {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out: number[] = [];
  for (const c of clean) { val = (val << 5) | A.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export function totpAt(secret: Buffer, step: number): string {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', secret).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}
const safeEq = (a: string, b: string) => {
  const x = crypto.createHash('sha256').update(a).digest(); const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y) && a.length === b.length;
};

// ---------------------------------------------------------------- helpers
function parseCookies(h?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(h || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const v = part.slice(i + 1).trim();
    try { out[part.slice(0, i).trim()] = decodeURIComponent(v); } catch { out[part.slice(0, i).trim()] = v; }
  }
  return out;
}
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const ms = (iso?: string) => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : NaN; };
const isActiveSub = (u: any) => u.subscription_status === 'active' || u.subscription_status === 'trialing';

// ---------------------------------------------------------------- visitor tracking (first-party, anonymous)
const VID = 'nvid';
export function visitorTracker(o: { getDb: () => AnyDb; saveDb: () => void; sessionUserId: (req: Request) => string | undefined }) {
  let dirty = false;
  let seenToday: Record<string, string> = {}; // visitor -> day already counted (in memory)
  let seenDay = '';
  // New visitor records are rate limited per IP and the table is capped, so a cookieless script can't grow db.json
  // without bound (every record is persisted).
  const newPerIp: Record<string, number[]> = {};
  const MAX_VISITORS = Number(process.env.MAX_VISITOR_RECORDS || 200_000);
  const canCreate = (ip: string) => {
    const now = Date.now();
    const arr = (newPerIp[ip] || []).filter((t) => now - t < 3600_000);
    if (arr.length >= 20) { newPerIp[ip] = arr; return false; }
    arr.push(now); newPerIp[ip] = arr; return true;
  };
  const prune = () => {
    const db = o.getDb();
    const vs = db.visitors || {};
    const cutoff = Date.now() - 400 * DAY;
    for (const [k, v] of Object.entries(vs)) if ((v as any).l < cutoff && !(v as any).u) delete vs[k];
    const keys = Object.keys(vs);
    if (keys.length > MAX_VISITORS) {
      keys.filter((k) => !(vs[k] as any).u).sort((a, b) => (vs[a] as any).l - (vs[b] as any).l)
        .slice(0, keys.length - MAX_VISITORS).forEach((k) => delete vs[k]);
    }
    for (const k of Object.keys(newPerIp)) if (!newPerIp[k].some((t) => Date.now() - t < 3600_000)) delete newPerIp[k];
    dirty = true;
  };
  setInterval(() => { if (dirty) { dirty = false; o.saveDb(); } }, 60_000).unref?.();
  setInterval(prune, 3600_000).unref?.();
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      const p = req.path;
      const isApi = p.startsWith('/api/');
      const isPage = req.method === 'GET' && !isApi && !path.extname(p) && String(req.headers.accept || '').includes('text/html');
      if (!isApi && !isPage) return next();
      if (p.startsWith('/api/webhooks') || p.startsWith('/api/uploads')) return next();
      const ap = String(process.env.ADMIN_PATH || '');
      if (ap.length > 10 && req.originalUrl.startsWith(ap)) return next();
      if (BOT_UA.test(String(req.headers['user-agent'] || '')) || req.headers['purpose'] === 'prefetch') return next();
      const db = o.getDb();
      if (!db.visitors) db.visitors = {};
      if (!db.activity_days) db.activity_days = {};
      let id = parseCookies(req.headers.cookie)[VID];
      if (!id || !/^[a-f0-9]{32}$/.test(id) || (!db.visitors[id] && isApi)) {
        if (!isPage) return next(); // only real page loads create a visitor
        if (!canCreate(String(req.ip || req.socket.remoteAddress || ''))) return next();
        if (Object.keys(db.visitors).length > MAX_VISITORS * 1.1) prune();
        id = crypto.randomBytes(16).toString('hex');
        res.cookie(VID, id, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 400 * DAY, path: '/' });
      }
      const now = Date.now();
      const v = db.visitors[id] || (db.visitors[id] = { f: now, l: now });
      v.l = now;
      const uid = o.sessionUserId(req);
      if (uid && v.u !== uid) v.u = uid;
      const day = new Date(now).toISOString().slice(0, 10);
      if (seenDay !== day) { seenDay = day; seenToday = {}; }
      if (seenToday[id] !== day) {
        seenToday[id] = day;
        const last = (v as any).d;
        if (last !== day) { (v as any).d = day; db.activity_days[day] = (db.activity_days[day] || 0) + 1; }
      }
      dirty = true;
    } catch (_) { /* never break the app for stats */ }
    next();
  };
}

// ---------------------------------------------------------------- stats
type Metric = 'live' | 'total' | 'registered' | 'generators' | 'subscribers';
const METRICS: Metric[] = ['live', 'total', 'registered', 'generators', 'subscribers'];

function planLabel(u: any, plans: any[]): string {
  if (!isActiveSub(u)) return 'Free';
  const p = plans.find((x) => x.key === u.plan_key);
  if (!p) return u.plan === 'starter' ? 'Starter' : u.plan === 'pro' ? 'Creator' : 'Subscriber';
  return p.tier === 'starter' ? `Starter${p.cycle === 'annual' ? ' · yearly' : ''}` : `Creator ${p.credits}${p.cycle === 'annual' ? ' · yearly' : ''}`;
}
function monthlyPrice(u: any, plans: any[]): number {
  // unknown plan key (e.g. set by hand): cheapest monthly plan of the user's tier
  const tier = u.plan === 'starter' ? 'starter' : 'creator';
  const p = plans.find((x) => x.key === u.plan_key) || plans.filter((x) => x.tier === tier && x.cycle === 'monthly').sort((a, b) => a.price - b.price)[0];
  if (!p) return 0;
  return p.cycle === 'annual' ? p.price / 12 : p.price;
}

function allPayments(db: AnyDb, topups: any[]) {
  const list: any[] = [...(db.payments_log || [])];
  const have = new Set(list.map((p) => p.id));
  for (const [id, t] of Object.entries<any>(db.whop_topups || {})) {
    if (have.has(id)) continue;
    const pack = topups.find((x) => x.credits === t.credits);
    list.push({ id, user_id: t.user_id, kind: 'topup', credits: t.credits, amount_usd: pack ? pack.price : 0, created_at: t.created_at });
  }
  return list.filter((p) => Number.isFinite(ms(p.created_at))).sort((a, b) => ms(b.created_at) - ms(a.created_at));
}

function subscribedAt(u: any, db: AnyDb): number {
  const t = ms(u.subscribed_at);
  if (Number.isFinite(t)) return t;
  const pays = (db.payments_log || []).filter((p: any) => p.user_id === u.user_id && p.kind === 'subscription').map((p: any) => ms(p.created_at)).filter(Number.isFinite);
  if (pays.length) return Math.min(...pays);
  const pe = ms(u.period_end);
  if (Number.isFinite(pe)) return pe - (u.billing_cycle === 'annual' ? 365 : 30) * DAY;
  return ms(u.created_at);
}

function events(db: AnyDb): Record<Exclude<Metric, 'live'>, number[]> {
  const users = Object.values<any>(db.users || {});
  const registered = users.map((u) => ms(u.created_at)).filter(Number.isFinite);
  const firstGen: Record<string, number> = {};
  for (const p of Object.values<any>(db.projects || {})) {
    if (!p.user_id || !db.users[p.user_id]) continue;
    const t = ms(p.created_at); if (!Number.isFinite(t)) continue;
    if (!(p.user_id in firstGen) || t < firstGen[p.user_id]) firstGen[p.user_id] = t;
  }
  const subscribers = users.filter(isActiveSub).map((u) => subscribedAt(u, db)).filter(Number.isFinite);
  const anon = Object.values<any>(db.visitors || {}).filter((v) => !v.u).map((v) => v.f);
  return { total: [...anon, ...registered], registered, generators: Object.values(firstGen), subscribers };
}

/** Bucket boundaries in the viewer's timezone (tz = minutes east of UTC, e.g. 180 for MSK). */
function buckets(period: string, tz: number, earliest: number) {
  const off = tz * 60000;
  const now = Date.now();
  const todayStart = Math.floor((now + off) / DAY) * DAY - off;
  let days: number;
  if (period === 'all') days = Math.max(7, Math.ceil((todayStart - (Number.isFinite(earliest) ? earliest : todayStart)) / DAY) + 1);
  else days = Math.max(1, Math.min(366, Number(period) || 7));
  // daily points for short ranges, weekly / monthly for long ones (keeps the curve readable)
  const step = days <= 45 ? 1 : days <= 400 ? 7 : 30;
  const n = Math.ceil(days / step);
  const start = todayStart - (n * step - 1) * DAY;
  const edges: number[] = [];
  for (let i = 0; i <= n; i++) edges.push(start + i * step * DAY);
  return { edges, step, start, end: edges[n], len: edges[n] - start };
}
function countInto(ts: number[], edges: number[]): number[] {
  const out = new Array(edges.length - 1).fill(0);
  const span = edges[1] - edges[0];
  for (const t of ts) { if (t < edges[0] || t >= edges[edges.length - 1]) continue; out[Math.floor((t - edges[0]) / span)]++; }
  return out;
}

function overview(db: AnyDb, period: string, tz: number) {
  const ev = events(db);
  const now = Date.now();
  const earliest = Math.min(...[...ev.total, ...ev.registered].filter(Number.isFinite), now);
  const b = buckets(period, tz, earliest);
  const prevEdges = b.edges.map((e) => e - b.len);
  const series: Record<string, number[]> = {};
  const previous: Record<string, number[] | null> = {};
  const periodNew: Record<string, number> = {};
  const prevNew: Record<string, number> = {};
  for (const m of ['total', 'registered', 'generators', 'subscribers'] as const) {
    series[m] = countInto(ev[m], b.edges);
    previous[m] = period === 'all' ? null : countInto(ev[m], prevEdges);
    periodNew[m] = series[m].reduce((a, c) => a + c, 0);
    prevNew[m] = previous[m] ? previous[m]!.reduce((a, c) => a + c, 0) : 0;
  }
  // Live: daily active visitors (unique per UTC day), max per bucket.
  const ad = db.activity_days || {};
  const dauFor = (edges: number[]) => edges.slice(0, -1).map((e, i) => {
    let mx = 0;
    for (let t = e; t < edges[i + 1]; t += DAY) mx = Math.max(mx, ad[new Date(t + 12 * 3600000).toISOString().slice(0, 10)] || 0);
    return mx;
  });
  series.live = dauFor(b.edges);
  previous.live = period === 'all' ? null : dauFor(prevEdges);
  periodNew.live = Math.max(0, ...series.live);
  prevNew.live = previous.live ? Math.max(0, ...previous.live) : 0;
  const visitors = Object.values<any>(db.visitors || {});
  const users = Object.values<any>(db.users || {});
  const totals = {
    live: new Set(visitors.filter((v) => now - v.l < 5 * 60000).map((v) => v.u || v)).size,
    total: visitors.filter((v) => !v.u).length + users.length,
    registered: users.length,
    generators: new Set(Object.values<any>(db.projects || {}).map((p) => p.user_id).filter((id) => id && db.users[id])).size,
    subscribers: users.filter(isActiveSub).length,
  };
  return { period, step: b.step, start: b.start, end: b.end, labels: b.edges.slice(0, -1), totals, series, previous, periodNew, prevNew, tracking_since: visitors.length ? Math.min(...visitors.map((v) => v.f)) : null };
}

function userList(db: AnyDb, plans: any[], topups: any[]) {
  const gens: Record<string, number> = {};
  for (const p of Object.values<any>(db.projects || {})) if (p.user_id) gens[p.user_id] = (gens[p.user_id] || 0) + 1;
  const paid: Record<string, number> = {};
  for (const p of allPayments(db, topups)) paid[p.user_id] = (paid[p.user_id] || 0) + (Number(p.amount_usd) || 0);
  const lastSeen: Record<string, number> = {};
  for (const v of Object.values<any>(db.visitors || {})) if (v.u) lastSeen[v.u] = Math.max(lastSeen[v.u] || 0, v.l);
  return Object.values<any>(db.users || {}).map((u) => ({
    id: u.user_id,
    name: u.name || '',
    username: u.username || '',
    email: u.email || '',
    plan: planLabel(u, plans),
    subscribed: isActiveSub(u),
    status: u.subscription_status || 'free',
    credits: Math.round(Number(u.credits) || 0),
    generations: gens[u.user_id] || 0,
    created_at: u.created_at || null,
    subscribed_at: isActiveSub(u) ? new Date(subscribedAt(u, db)).toISOString() : null,
    monthly_usd: isActiveSub(u) ? Math.round(monthlyPrice(u, plans) * 100) / 100 : 0,
    paid_usd: Math.round((paid[u.user_id] || 0) * 100) / 100,
    last_seen: lastSeen[u.user_id] ? new Date(lastSeen[u.user_id]).toISOString() : null,
    flagged: !!u.mod_flagged,
  })).sort((a, b) => (ms(b.created_at) || 0) - (ms(a.created_at) || 0));
}

function finance(db: AnyDb, period: string, tz: number, plans: any[], topups: any[]) {
  const pays = allPayments(db, topups);
  const earliest = pays.length ? ms(pays[pays.length - 1].created_at) : Date.now();
  const b = buckets(period, tz, earliest);
  const inP = pays.filter((p) => ms(p.created_at) >= b.start && ms(p.created_at) < b.end);
  const prevP = period === 'all' ? [] : pays.filter((p) => ms(p.created_at) >= b.start - b.len && ms(p.created_at) < b.start);
  const sum = (l: any[]) => Math.round(l.reduce((a, p) => a + (Number(p.amount_usd) || 0), 0) * 100) / 100;
  const subs = Object.values<any>(db.users || {}).filter(isActiveSub);
  const mrr = Math.round(subs.reduce((a, u) => a + monthlyPrice(u, plans), 0) * 100) / 100;
  const series = b.edges.slice(0, -1).map((e, i) => sum(inP.filter((p) => ms(p.created_at) >= e && ms(p.created_at) < b.edges[i + 1])));
  const emails: Record<string, string> = {};
  for (const u of Object.values<any>(db.users || {})) emails[u.user_id] = u.email || u.username || u.user_id;
  return {
    period, labels: b.edges.slice(0, -1), step: b.step, series,
    revenue: sum(inP), prev_revenue: period === 'all' ? null : sum(prevP),
    revenue_all_time: sum(pays),
    subscription_revenue: sum(inP.filter((p) => p.kind === 'subscription')),
    topup_revenue: sum(inP.filter((p) => p.kind === 'topup')),
    payments_count: inP.length,
    mrr, arr: Math.round(mrr * 12 * 100) / 100,
    subscribers: subs.length,
    arppu: subs.length ? Math.round((mrr / subs.length) * 100) / 100 : 0,
    paying_customers: new Set(pays.map((p) => p.user_id)).size,
    profit: (() => { const api = apiCostEntries(db); return { period: profit(pays, api, b.start, b.end), all_time: profit(pays, api, 0, Date.now() + DAY), rates: { fee_pct: EST_FEE_PCT * 100, fee_fixed: EST_FEE_FIXED, affiliate_pct: AFFILIATE_PCT * 100 } }; })(),
    payments: inP.slice(0, 200).map((p) => {
      const plan = plans.find((x) => x.key === p.plan_key);
      return {
        id: String(p.id).slice(-8), kind: p.kind, amount_usd: p.amount_usd, created_at: p.created_at, who: emails[p.user_id] || 'unknown',
        what: p.kind === 'topup' ? `${p.credits} credits` : plan ? `${plan.tier === 'starter' ? 'Starter' : `Creator ${plan.credits}`} · ${plan.cycle === 'annual' ? 'yearly' : 'monthly'}${p.promo ? ' · intro' : ''}` : 'Subscription',
      };
    }),
  };
}

// ---------------------------------------------------------------- profit (fees, affiliate, API cost)
// Whop fees: actual fee lines per payment once synced from Whop; otherwise an estimate at the account's base
// card rate (2.7% + $0.30, from Whop "Retrieve account fees"). Affiliate: actual lines; unsynced payments that
// came through an affiliate are estimated at the program's commission (30%). API cost: OpenRouter cost we record
// per finished job/edit (usage.cost of every response).
const EST_FEE_PCT = Number(process.env.ADMIN_EST_WHOP_FEE_PCT || 2.7) / 100;
const EST_FEE_FIXED = Number(process.env.ADMIN_EST_WHOP_FEE_FIXED || 0.3);
const AFFILIATE_PCT = Number(process.env.ADMIN_AFFILIATE_PCT || 30) / 100;
const r2 = (n: number) => Math.round(n * 100) / 100;

function apiCostEntries(db: AnyDb): { t: number; usd: number }[] {
  const log: any[] = db.api_cost_log || [];
  const logged: Record<string, number> = {};
  const out: { t: number; usd: number }[] = [];
  for (const e of log) { const t = ms(e.at); if (!Number.isFinite(t)) continue; out.push({ t, usd: Number(e.usd) || 0 }); logged[e.project_id] = (logged[e.project_id] || 0) + (Number(e.usd) || 0); }
  // jobs finished before the log existed: their total, dated by the project's last completion
  for (const p of Object.values<any>(db.projects || {})) {
    const rest = (Number(p.cost_usd) || 0) - (logged[p.id] || 0);
    if (rest <= 1e-6) continue;
    const t = ms(p.completed_at || p.updated_at || p.created_at);
    if (Number.isFinite(t)) out.push({ t, usd: rest });
  }
  return out;
}

function profit(pays: any[], api: { t: number; usd: number }[], from: number, to: number) {
  const inP = pays.filter((p) => ms(p.created_at) >= from && ms(p.created_at) < to);
  let revenue = 0, feeAct = 0, feeEst = 0, affAct = 0, affEst = 0, other = 0, synced = 0;
  for (const p of inP) {
    const amt = Number(p.amount_usd) || 0;
    revenue += amt;
    if (p.fees) { synced++; feeAct += p.fees.whop || 0; affAct += p.fees.affiliate || 0; other += p.fees.other || 0; }
    else if (amt > 0) { feeEst += amt * EST_FEE_PCT + EST_FEE_FIXED; if (p.referred) affEst += amt * AFFILIATE_PCT; }
  }
  const apiCost = api.filter((e) => e.t >= from && e.t < to).reduce((a, e) => a + e.usd, 0);
  const fees = feeAct + feeEst, aff = affAct + affEst;
  return {
    revenue: r2(revenue), payments: inP.length, synced,
    whop_fees: r2(fees), whop_fees_actual: r2(feeAct), whop_fees_estimated: r2(feeEst),
    affiliate: r2(aff), affiliate_actual: r2(affAct), affiliate_estimated: r2(affEst),
    other: r2(other), api_cost: r2(apiCost),
    net: r2(revenue - fees - aff - other - apiCost),
  };
}

// ---------------------------------------------------------------- panel
export function mountAdmin(app: Express, d: Deps) {
  const BASE = String(process.env.ADMIN_PATH || '').trim();
  const HASH = String(process.env.ADMIN_PASSWORD_HASH || '').trim();
  const TOTP = base32Decode(String(process.env.ADMIN_TOTP_SECRET || ''));
  if (!/^\/_[A-Za-z0-9_-]{32,}$/.test(BASE) || !/^\$2[aby]\$\d\d\$/.test(HASH) || TOTP.length < 10) return; // panel off

  const COOKIE = 'nas';
  const ABS_TTL = 2 * 3600_000, IDLE_TTL = 30 * 60_000;
  const sessions = new Map<string, { exp: number; idle: number; csrf: string; ua: string }>();
  const fails = new Map<string, { n: number; first: number; until: number }>();
  let globalFails: number[] = [];
  let globalUntil = 0;
  let lastStep = 0;
  setInterval(() => {
    const now = Date.now();
    for (const [k, s] of sessions) if (s.exp < now || s.idle < now) sessions.delete(k);
    for (const [k, f] of fails) if (f.until < now && now - f.first > 3600_000) fails.delete(k);
  }, 60_000).unref?.();

  const security = (res: Response) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
  };
  const session = (req: Request) => {
    const tok = parseCookies(req.headers.cookie)[COOKIE];
    if (!tok) return null;
    const key = sha(tok);
    const s = sessions.get(key);
    const now = Date.now();
    if (!s) return null;
    if (s.exp < now || s.idle < now || s.ua !== sha(String(req.headers['user-agent'] || ''))) { sessions.delete(key); return null; }
    s.idle = now + IDLE_TTL;
    return { key, ...s };
  };
  const sameOrigin = (req: Request) => {
    const o = String(req.headers.origin || '');
    if (!o) return String(req.headers['sec-fetch-site'] || 'same-origin') === 'same-origin';
    try { return new URL(o).host === req.headers.host; } catch { return false; }
  };
  const cookieOpts = (req: Request) => ({ httpOnly: true, secure: true, sameSite: 'strict' as const, path: BASE, maxAge: ABS_TTL });

  const indexFile = path.join(d.distDir, 'index.html');
  const assets = express.static(path.join(d.distDir, 'assets'), { index: false, fallthrough: true, dotfiles: 'deny', maxAge: 0 });

  app.use(async (req: Request, res: Response, next: NextFunction) => {
    const url = req.originalUrl.split('?')[0];
    if (url !== BASE && !url.startsWith(BASE + '/')) return next(); // case-sensitive exact prefix
    const sub = url.slice(BASE.length) || '';

    // Panel page (login screen or dashboard is decided client-side)
    if (req.method === 'GET' && (sub === '' || sub === '/')) {
      if (!fs.existsSync(indexFile)) return next();
      if (sub === '') { security(res); return res.redirect(302, BASE + '/'); }
      security(res);
      return res.sendFile(indexFile);
    }
    if (req.method === 'GET' && sub.startsWith('/assets/')) {
      security(res);
      req.url = sub.slice('/assets'.length);
      return assets(req, res, () => { req.url = req.originalUrl; next(); });
    }

    // Login (the only API call allowed without a session)
    if (req.method === 'POST' && sub === '/api/login') {
      security(res);
      if (!req.is('application/json') || !sameOrigin(req)) return res.status(403).json({ error: 'forbidden' });
      return void (async () => {
        const ip = String(req.ip || 'ip');
        const now = Date.now();
        globalFails = globalFails.filter((t) => now - t < 3600_000);
        const f = fails.get(ip);
        if ((f && f.until > now) || globalUntil > now) return res.status(429).json({ error: 'locked', message: 'Too many attempts. Try again later.' });
        const pw = String(req.body?.password || '').slice(0, 256);
        const code = String(req.body?.code || '').replace(/\s/g, '').slice(0, 6);
        const pwOk = await bcrypt.compare(pw, HASH); // always runs (constant work)
        const step = Math.floor(now / 30000);
        let codeOk = false, usedStep = 0;
        for (const s of [step - 1, step, step + 1]) { if (safeEq(totpAt(TOTP, s), code.padStart(6, 'x')) && s > lastStep) { codeOk = true; usedStep = s; } }
        if (!(pwOk && codeOk && /^\d{6}$/.test(code))) {
          const rec = f && now - f.first < 15 * 60_000 ? f : { n: 0, first: now, until: 0 };
          rec.n++;
          if (rec.n >= 5) rec.until = now + 15 * 60_000 * Math.min(8, 2 ** Math.floor((rec.n - 5) / 5)); // 15 min, doubling
          fails.set(ip, rec);
          globalFails.push(now);
          if (globalFails.length >= 30) globalUntil = now + 15 * 60_000;
          await new Promise((r) => setTimeout(r, 400 + crypto.randomInt(300)));
          return res.status(401).json({ error: 'invalid', message: 'Invalid password or code.' });
        }
        lastStep = usedStep; // a TOTP code works once
        fails.delete(ip);
        const tok = crypto.randomBytes(32).toString('base64url');
        const csrf = crypto.randomBytes(24).toString('base64url');
        sessions.set(sha(tok), { exp: now + ABS_TTL, idle: now + IDLE_TTL, csrf, ua: sha(String(req.headers['user-agent'] || '')) });
        res.cookie(COOKIE, tok, cookieOpts(req));
        res.json({ ok: true, csrf, expires_at: now + ABS_TTL });
      })().catch(() => res.status(500).json({ error: 'server_error' }));
    }

    // Everything else needs a valid session; otherwise behave like any unknown URL.
    const s = sub.startsWith('/api/') ? session(req) : null;
    if (!s) return next();
    security(res);
    if (req.method !== 'GET') {
      if (!sameOrigin(req) || !safeEq(String(req.headers['x-csrf'] || ''), s.csrf)) return res.status(403).json({ error: 'forbidden' });
    }
    const db = d.getDb();
    const period = ['7', '30', '90', 'all'].includes(String(req.query.period)) ? String(req.query.period) : '7';
    const tz = Math.max(-840, Math.min(840, Number(req.query.tz) || 0));
    try {
      if (req.method === 'GET' && sub === '/api/me') return res.json({ ok: true, csrf: s.csrf, expires_at: s.exp });
      if (req.method === 'POST' && sub === '/api/logout') { sessions.delete(s.key); res.clearCookie(COOKIE, { path: BASE, httpOnly: true, secure: true, sameSite: 'strict' }); return res.json({ ok: true }); }
      if (req.method === 'GET' && sub === '/api/overview') return res.json(overview(db, period, tz));
      if (req.method === 'GET' && sub === '/api/users') return res.json({ users: userList(db, d.plans, d.topups) });
      if (req.method === 'GET' && sub === '/api/finance') {
        const f: any = finance(db, period, tz, d.plans, d.topups);
        f.openrouter = d.openrouterUsage ? await d.openrouterUsage().catch(() => null) : null;
        return res.json(f);
      }
      // Starter intro price ($12.99 first month): on/off + limit. POST goes through the CSRF check above.
      if (d.intro && req.method === 'GET' && sub === '/api/intro') return res.json(d.intro.get());
      if (d.intro && req.method === 'POST' && sub === '/api/intro') {
        const b = req.body || {};
        try { return res.json(d.intro.set({ enabled: b.enabled, limit: b.limit })); }
        catch { return res.status(400).json({ error: 'bad_limit' }); }
      }
      if (d.referral && req.method === 'GET' && sub === '/api/referrals') return res.json(d.referral.stats());
      if (d.retention && req.method === 'GET' && sub === '/api/retention') return res.json(d.retention.get());
      if (d.retention && req.method === 'POST' && sub === '/api/retention') {
        try { return res.json(d.retention.set(req.body || {})); }
        catch { return res.status(400).json({ error: 'bad_retention' }); }
      }
    } catch (e: any) {
      console.error('[admin] error', e?.message);
      return res.status(500).json({ error: 'server_error' });
    }
    return res.status(404).json({ error: 'not_found' });
  });
}

export { METRICS };
