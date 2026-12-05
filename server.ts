import { PLANS, findPlan, planByVariant, createCheckout, createCheckoutFor, verifyWebhook, pick, PlanDef, TOPUPS, topUpByVariant, STARTER_INTRO, isIntroVariant } from './whop';
import { canonicalEmail } from './referral';
import { ensureRefCode, backfillRefCodes, applyReferral, noteSignals, availableRewards, consumeReward, publicReferral, referralStats, parseCookies, REF_COOKIE, DEVICE_COOKIE, REFERRAL_PERCENT, REFERRAL_PRICE, RefDb, Signals } from './referral';
import express, { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import multer from 'multer';
import crypto from 'crypto';
import { spawn } from 'child_process';
import https from 'https';
import dotenv from 'dotenv';
import { runVideoPipeline, newCostTracker, CostTracker, levelCfg, normLevel, Level, ffmpeg, withCleanOutput, stripProvenance, run, pyBin } from './videoPipeline';
import { applyCreatedEdit, runSourceEdit, applySourceEdit, SourceState } from './editEngine';
import { planCreation, estimateCreation, runLongVideoPipeline, decideSourceLayout } from './longForm';
import { probeVideo } from './smartReframe';
import { moderatePrompt, moderateMedia, recordViolation, restriction, POLICY_MSG, FILE_POLICY_MSG, Violation } from './moderation';
import { CaptionStyle } from './captionStyle';
import { burnWatermark } from './watermark';
import { mountAdmin, visitorTracker } from './admin';
import { startGoogleAuth, handleGoogleCallback, consumeGoogleTicket, authOrigin, mergeGoogleProfile, GoogleProfile } from './googleAuth';
import { getRetentionSettings, setRetentionSettings, publicRetention, retentionDaysFor, applyRetentionPlanChange, annotateProject, isLiveProject, runRetentionCleanup, logCleanupCounts, liveFileNames, safeUploadPath, safeWorkDir, projectFileUrls, copyWorkDirSafe, expireProject, RetentionUser } from './retention';
import { safeDownload, sameOriginRequest, validateMediaFile, freeBytes, MIN_FREE_BYTES, Semaphore, scrubPaths, userSafeError, looksLikePlaylist } from './security';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT || 3000);

// Directories
const DATA_DIR = path.resolve(__dirname, 'data');
const UPLOADS_DIR = path.resolve(__dirname, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// OpenRouter Key (Secure server-side ONLY - never exposed to clients)
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
if (!OPENROUTER_API_KEY) console.warn('⚠️  OPENROUTER_API_KEY is not set — generation will fail.');

// In-Memory & Persistent Storage
interface Project {
  id: string;
  user_id?: string;
  prompt: string;
  format_id: string;
  language: string;
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'deleted';
  progress: number;
  progress_message: string;
  video_url?: string;
  poster_url?: string;
  audio_url?: string;
  scenes?: any[];
  full_script?: string;
  error?: string;
  error_message?: string;
  created_at: string;
  updated_at: string;
  completed_at?: string;
  source_video_url?: string;
  logo_url?: string;
  product_images?: string[];
  subtitle_style?: string;
  modified_from?: string;
  replaced_by?: string;      // live successor after a successful edit
  title?: string;
  words?: any[];
  cost_usd?: number;
  credits_charged?: number;
  credits_reserved?: number;
  cost_breakdown?: any[];
  level?: Level;
  style?: CaptionStyle;
  kind?: 'create' | 'source';
  source_state?: SourceState;
  edit_notes?: string[];
  edit_summary?: string;
  voice?: string;
  // output format: short = vertical 9:16 (default), long = horizontal 16:9 long-form
  format?: 'short' | 'long';
  aspect?: '9:16' | '16:9';
  target_seconds?: number | null;
  format_reason?: string;
  duration?: number;
  chapters?: { title: string; start: number }[];
  watermarked?: boolean;       // delivered MP4 carries the moving nind watermark
  clean_video?: string;        // un-watermarked master, kept in work_<id>/ (never served directly)
  description?: string;
  deleted_at?: string;         // retention cleanup (files gone; billing history kept)
}

interface User {
  user_id: string;
  id?: string;
  username: string;
  email: string;
  name: string;
  avatar?: string;
  picture?: string;
  name_manual?: boolean;
  picture_manual?: boolean;
  bio?: string;
  role: string;
  credits: number;
  created_at: string;
  authProvider?: string;
  plan?: string;
  subscription_status?: string;
  // Whop subscription state
  plan_key?: string;            // e.g. creator3000_monthly
  plan_credits?: number;        // credits per month of the plan
  billing_cycle?: 'monthly' | 'annual';
  sub_credits?: number;         // remaining credits of the current subscription month (expire at period end)
  last_deposit?: number;
  whop_membership_id?: string;
  whop_user_id?: string;
  next_credit_at?: string;      // annual plans: next monthly credit refill
  period_end?: string;
  cancel_at_period_end?: boolean;
  ever_subscribed?: boolean;      // had any paid subscription (not eligible for the Starter intro price)
  starter_promo_used?: boolean;
  intro_period?: boolean;      // current paid period is the $12.99 intro month (watermark stays on)
  // content moderation (see moderation.ts)
  mod_violations?: Violation[];
  mod_blocked_until?: string;
  mod_flagged?: boolean;       // set after 10 violations: generation disabled until an admin clears it
  subscribed_at?: string;      // when the current subscription started (admin stats)
  retention_grace_until?: string; // after a downgrade/expiry, don't wipe until this time
  // referral program (see referral.ts)
  ref_code?: string;
  referred_by?: string;
  ref_rewards_earned?: number;
  ref_rewards_used?: number;
  ref_consumed_keys?: string[];
  ip_hashes?: string[];
  device_hashes?: string[];
}

interface Database {
  users: Record<string, User>;
  projects: Record<string, Project>;
  notifications: any[];
  chunk_uploads: Record<string, { total_chunks: number; chunks: Record<number, string>; filename: string }>;
  whop_events?: Record<string, string>;      // webhook-id / event id -> processed at (idempotency)
  whop_payments?: Record<string, string>;    // payment id -> user id (credits granted once per payment)
  whop_checkouts?: Record<string, { user_id: string; plan_key: string; created_at: string }>;
  whop_unmatched?: any[];                    // paid events we could not map to a user (manual review)
  starter_promo_count?: number;              // Starter intro ($12.99) first payments seen by webhook
  intro_settings?: { enabled: boolean; limit: number; updated_at?: string }; // admin: Starter intro on/off + limit
  retention_settings?: { free: number; intro: number; starter: number; creator: number; grace_days: number; updated_at?: string };
  retention_live_at?: string;
  referrals?: any[];                         // referral signups: rewarded / rejected with a reason code (hashed signals only)
  referral_salt?: string;
  whop_topups?: Record<string, { user_id: string; credits: number; created_at: string }>;
  support_requests?: SupportRequest[];
  sessions?: Record<string, SessionRec>;     // sha256(token) -> session
  // Admin stats (first-party only, no third-party analytics)
  api_cost_log?: { at: string; usd: number; project_id: string; user_id?: string }[]; // OpenRouter cost per finished job / edit
  payments_log?: PaymentRec[];               // every paid Whop event with its amount and time
  visitors?: Record<string, { f: number; l: number; u?: string }>; // anonymous visitor id -> first/last seen (ms), linked user
  activity_days?: Record<string, number>;    // 'YYYY-MM-DD' (UTC) -> unique active visitors that day
}

interface PaymentRec {
  id: string; user_id: string; kind: 'subscription' | 'topup'; plan_key?: string; credits: number; amount_usd: number; promo?: boolean; created_at: string;
  referred?: boolean;                                                   // webhook showed an affiliate on the payment
  referral?: boolean;                                                   // first payment on the Starter Referral price (35% off)
  fees?: { whop: number; affiliate: number; other: number; at: string }; // actual fee lines from Whop (GET /payments/{id}/fees)
  fee_tries?: number;
}

/** Payment amount in USD from a Whop payment object (falls back to our list price). */
function paidAmount(d: any, fallback: number): number {
  for (const k of ['final_amount', 'usd_total', 'total', 'subtotal', 'amount']) {
    const v = Number(d?.[k]);
    if (Number.isFinite(v) && v > 0) return v > fallback * 20 && fallback > 0 ? Math.round(v) / 100 : Math.round(v * 100) / 100; // cents guard
  }
  return fallback;
}
/** The amount Whop reports as paid (USD), or null when the event carries none. */
function reportedAmount(d: any, expected: number): number | null {
  if (!(paidAmount(d, -1) > 0)) return null; // no amount field at all
  return paidAmount(d, expected);           // with the cents guard
}
/** Metadata-only matches (unknown Whop price id) are trusted only if the payment really covers the price. */
function coversPrice(d: any, price: number): boolean {
  const v = reportedAmount(d, price);
  return v !== null && v + 0.01 >= price * 0.95;
}
function logPayment(rec: PaymentRec) {
  if (!db.payments_log) db.payments_log = [];
  if (rec.id && db.payments_log.some((p) => p.id === rec.id)) return;
  db.payments_log.push(rec);
  setTimeout(() => { syncPaymentFees().catch(() => {}); }, 90_000).unref?.();
}
const hasAffiliate = (d: any) => !!(d?.affiliate || d?.affiliate_id || d?.affiliate_user_id || d?.referrer || d?.membership?.affiliate);

/**
 * Admin finance: pulls each logged Whop payment's real fee lines (Whop fee + processing, affiliate commission,
 * taxes/other) once. Read-only Whop API call, free. Payments without lines yet are retried with backoff.
 */
let feeSyncRunning = false;
async function syncPaymentFees() {
  const key = process.env.WHOP_API_KEY;
  if (!key || feeSyncRunning) return;
  feeSyncRunning = true;
  try {
    const todo = (db.payments_log || []).filter((p) => !p.fees && /^pay_/.test(p.id) && (p.fee_tries || 0) < 12).slice(0, 25);
    let changed = false;
    for (const p of todo) {
      try {
        const r = await fetch(`https://api.whop.com/api/v1/payments/${encodeURIComponent(p.id)}/fees`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
        const j: any = r.ok ? await r.json() : null;
        const lines: any[] = Array.isArray(j?.data) ? j.data : [];
        if (!lines.length) { p.fee_tries = (p.fee_tries || 0) + 1; changed = true; continue; }
        const f = { whop: 0, affiliate: 0, other: 0 };
        for (const l of lines) {
          const v = Math.abs(Number(l?.settlement_amount?.amount ?? l?.amount?.amount ?? l?.amount ?? 0)) || 0;
          if (l?.type === 'affiliate_program_fee' || /affiliate/.test(String(l?.origin || ''))) f.affiliate += v;
          else if (l?.type === 'whop_fee' || l?.type === 'processing_fee') f.whop += v;
          else f.other += v;
        }
        const r2 = (n: number) => Math.round(n * 100) / 100;
        p.fees = { whop: r2(f.whop), affiliate: r2(f.affiliate), other: r2(f.other), at: new Date().toISOString() };
        changed = true;
      } catch { p.fee_tries = (p.fee_tries || 0) + 1; changed = true; }
    }
    if (changed) saveDb();
  } finally { feeSyncRunning = false; }
}
setInterval(() => { syncPaymentFees().catch(() => {}); }, 30 * 60_000).unref?.();
setTimeout(() => { syncPaymentFees().catch(() => {}); }, 60_000).unref?.();

/** OpenRouter account spend (GET /api/v1/key, free; cached 5 min). Covers every call made with our key. */
let orUsageCache: { at: number; v: any } | null = null;
async function openrouterUsage() {
  if (orUsageCache && Date.now() - orUsageCache.at < 5 * 60_000) return orUsageCache.v;
  const key = process.env.OPENROUTER_API_KEY;
  let v: any = null;
  if (key) {
    try {
      const r = await fetch('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
      const d: any = r.ok ? (await r.json())?.data : null;
      if (d) v = { total: Number(d.usage) || 0, day: d.usage_daily ?? null, week: d.usage_weekly ?? null, month: d.usage_monthly ?? null };
    } catch { /* offline */ }
  }
  orUsageCache = { at: Date.now(), v };
  return v;
}

interface SessionRec { user_id: string; created_at: string; expires_at: number }

interface SupportRequest {
  id: string;
  user_id?: string;
  email: string;
  subject: string;
  message: string;
  faq_id?: string;
  created_at: string;
  emailed: boolean;
}

let db: Database = {
  users: {},
  projects: {},
  notifications: [],
  chunk_uploads: {},
  whop_events: {},
  whop_payments: {},
  whop_checkouts: {},
  whop_unmatched: [],
  support_requests: [],
  sessions: {},
};

// One server process per data/ folder: two processes writing the same db.json would silently lose writes.
(() => {
  const lock = path.join(DATA_DIR, '.server.lock');
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
  try {
    const other = Number(fs.readFileSync(lock, 'utf8').trim());
    if (other && other !== process.pid) {
      let alive = false;
      try { process.kill(other, 0); alive = true; } catch (_) {}
      if (alive && process.env.ALLOW_SHARED_DATA !== '1') {
        console.error(`Another server process (pid ${other}) is using ${DATA_DIR}. Stop it first.`);
        process.exit(1);
      }
    }
  } catch (_) { /* no lock yet */ }
  fs.writeFileSync(lock, String(process.pid));
  const release = () => { try { if (fs.readFileSync(lock, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lock); } catch (_) {} };
  process.on('exit', release);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { release(); process.exit(0); });
})();

// Load database from disk
if (fs.existsSync(DB_FILE)) {
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    db = JSON.parse(raw);
    if (!db.users) db.users = {};
    if (!db.projects) db.projects = {};
    if (!db.notifications) db.notifications = [];
    if (!db.chunk_uploads) db.chunk_uploads = {};
    if (!db.whop_events) db.whop_events = {};
    if (!db.whop_payments) db.whop_payments = {};
    if (!db.whop_checkouts) db.whop_checkouts = {};
    if (!db.whop_unmatched) db.whop_unmatched = [];
    if (!db.support_requests) db.support_requests = [];
    if (!db.sessions) db.sessions = {};
  } catch (e) {
    // Never start with an empty DB on top of a broken file: keep a copy so nothing is lost.
    const bad = `${DB_FILE}.corrupt-${Date.now()}`;
    try { fs.copyFileSync(DB_FILE, bad); } catch (_) {}
    console.error(`Error loading db.json (copied to ${bad}):`, e);
    // fall back to the newest readable daily backup rather than starting empty
    let restored = false;
    try {
      const dir = path.join(path.dirname(DB_FILE), 'backups');
      const list = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse() : [];
      for (const f of list) {
        try { db = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); restored = true; console.error(`Restored the database from backups/${f}.`); break; } catch (_) {}
      }
      if (restored) {
        for (const k of ['users', 'projects', 'chunk_uploads', 'whop_events', 'whop_payments', 'whop_checkouts', 'sessions'] as const) if (!(db as any)[k]) (db as any)[k] = {};
        for (const k of ['notifications', 'whop_unmatched', 'support_requests'] as const) if (!(db as any)[k]) (db as any)[k] = [];
      }
    } catch (_) {}
    if (!restored && process.env.NODE_ENV === 'production') {
      console.error('Refusing to start with an unreadable database. Restore data/db.json from a backup.');
      process.exit(1);
    }
  }
}

/** Daily snapshot of db.json in data/backups/ (14 kept). Copy that folder off the server too. */
function backupDb() {
  try {
    if (!fs.existsSync(DB_FILE)) return;
    const dir = path.join(path.dirname(DB_FILE), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(dir, `db-${new Date().toISOString().slice(0, 10)}.json`);
    if (!fs.existsSync(out)) fs.copyFileSync(DB_FILE, out);
    const old = fs.readdirSync(dir).filter((f) => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().slice(0, -14);
    for (const f of old) fs.unlinkSync(path.join(dir, f));
  } catch (e: any) { console.error('[backup] db backup failed:', e?.message); }
}
setTimeout(backupDb, 30_000).unref?.();
setInterval(backupDb, 6 * 3600_000).unref?.();

function runVideoRetentionJob(phase: string) {
  try {
    const hadLiveAt = !!(db as any).retention_live_at;
    const dry = runRetentionCleanup({ db: db as any, uploadsDir: UPLOADS_DIR, dryRun: true });
    logCleanupCounts(phase, dry, true);
    const real = runRetentionCleanup({ db: db as any, uploadsDir: UPLOADS_DIR, dryRun: false });
    logCleanupCounts(phase, real, false);
    const wroteLiveAt = !hadLiveAt && !!(db as any).retention_live_at;
    if (wroteLiveAt || real.expired_projects || real.parts_removed || real.orphan_work_removed || real.stale_chunks) saveDb();
  } catch (e: any) {
    console.error('[retention] cleanup failed:', e?.message);
  }
}
setTimeout(() => runVideoRetentionJob('startup'), 20_000).unref?.();

/** Upload ownership for files uploaded before it was recorded: the project that first used a file owns it. */
(function backfillUploadOwners() {
  const owners = ((db as any).upload_owners ||= {}) as Record<string, string>;
  let n = 0;
  const projects = Object.values(db.projects).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  for (const p of projects) {
    for (const ref of [p.source_video_url, p.logo_url, ...(p.product_images || [])]) {
      if (typeof ref !== 'string') continue;
      const name = ref.replace(/^https?:\/\/[^/]+/i, '').split('/').pop() || '';
      if (!/^(api\/)?uploads\//.test(ref.replace(/^https?:\/\/[^/]+/i, '').replace(/^\//, '')) || /^work_/i.test(name)) continue;
      if (!owners[name]) { owners[name] = String(p.user_id); n++; }
    }
  }
  if (n) { console.log(`[security] backfilled ${n} upload owner record(s)`); saveDb(); }
})();
setInterval(() => {
  const owners = ((db as any).upload_owners || {}) as Record<string, string>;
  let changed = false;
  for (const name of Object.keys(owners)) {
    const p = safeUploadPath(UPLOADS_DIR, name);
    if (!p || !fs.existsSync(p) || !db.users[owners[name]]) { delete owners[name]; changed = true; }
  }
  const ev = db.whop_events || {};
  const cutoff = Date.now() - 90 * 24 * 3600_000;
  for (const [k, v] of Object.entries(ev)) { const t = Date.parse(String(v)); if (Number.isFinite(t) && t < cutoff) { delete ev[k]; changed = true; } }
  if (changed) saveDb();
}, 6 * 3600_000).unref?.();
setInterval(() => runVideoRetentionJob('daily'), 24 * 3600_000).unref?.();

/** Atomic write: a crash mid-write never leaves a half-written db.json. */
function saveDb() {
  try {
    const tmp = `${DB_FILE}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, JSON.stringify(db, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, DB_FILE); // atomic replace; fsync above makes it durable across power loss
  } catch (e) {
    console.error('Error saving db.json:', e);
  }
}

// Multer Storage Configuration
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = file.fieldname === 'chunk' ? '.part' : (path.extname(file.originalname || '').toLowerCase().replace(/[^a-z0-9.]/g, '') || '.bin').slice(0, 8);
    const unique = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`;
    cb(null, unique);
  },
});
// Only media files may be uploaded (they are served back from our own origin: no .html/.svg/.js).
const UPLOAD_EXT = /\.(mov|mp4|m4v|webm|mkv|avi|3gp|3g2|mts|m2ts|mpeg|mpg|wmv|qt|png|jpe?g|webp|gif|heic|heif|avif|bmp|mp3|m4a|wav|aac|ogg|oga|opus|flac)$/i;
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10, fieldSize: 4096, parts: 12 },
  fileFilter: (_req, file, cb) => {
    const ok = file.fieldname === 'file' && UPLOAD_EXT.test(file.originalname || '');
    if (!ok) return cb(new Error('unsupported_file_type'));
    cb(null, true);
  },
});
// Chunks: the client sends 1-2 MB pieces; 8 MB is plenty and keeps a single request from eating the disk.
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const chunkUpload = multer({
  storage,
  limits: { fileSize: MAX_CHUNK_BYTES, files: 1, fields: 10, fieldSize: 4096, parts: 12 },
  fileFilter: (_req, file, cb) => (file.fieldname === 'chunk' ? cb(null, true) : cb(new Error('unsupported_file_type'))),
});
/** Probing/moderating/thumbnailing uploads is CPU heavy: at most a few at a time across all users. */
const mediaSem = new Semaphore(Number(process.env.MEDIA_CHECK_CONCURRENCY || 3), 100);
/** Per-user upload volume per day (bytes), in memory. */
const UPLOAD_DAILY_BYTES = Number(process.env.UPLOAD_DAILY_MB || 5000) * 1024 * 1024;
const uploadVolume: Record<string, { day: string; bytes: number }> = {};
function uploadVolumeLeft(userId: string): number {
  const day = new Date().toISOString().slice(0, 10);
  const v = uploadVolume[userId];
  if (!v || v.day !== day) return UPLOAD_DAILY_BYTES;
  return UPLOAD_DAILY_BYTES - v.bytes;
}
function addUploadVolume(userId: string, bytes: number) {
  const day = new Date().toISOString().slice(0, 10);
  const v = uploadVolume[userId];
  if (!v || v.day !== day) uploadVolume[userId] = { day, bytes };
  else v.bytes += bytes;
}

/** Who uploaded which file: generation/edit requests may only reference the caller's own uploads. */
function recordUploadOwner(fileName: string, userId: string) {
  const m = ((db as any).upload_owners ||= {}) as Record<string, string>;
  m[path.basename(fileName)] = userId;
}
/**
 * Resolve a client-supplied upload reference ("/api/uploads/<name>") to a local path, only if it is a flat file of
 * uploads/ that this user uploaded. Work folders, other users' files and rendered outputs are refused.
 */
function ownedUploadPath(userId: string, ref: unknown): string | null {
  if (typeof ref !== 'string' || !ref || ref.length > 500) return null;
  const clean = ref.replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0];
  if (!/^\/(api\/)?uploads\/[^/\\]+$/.test(clean)) return null;
  const name = clean.split('/').pop() || '';
  if (/^work_/i.test(name) || name.startsWith('.') || name.endsWith('.part')) return null;
  const p = safeUploadPath(UPLOADS_DIR, name);
  if (!p) return null;
  const owners = ((db as any).upload_owners || {}) as Record<string, string>;
  if (owners[name] !== userId) return null;
  try { if (!fs.statSync(p).isFile()) return null; } catch { return null; }
  return p;
}
const uploadRef = (p: string) => `/api/uploads/${path.basename(p)}`;

const VIDEO_EXT = /\.(mov|mp4|m4v|webm|mkv|avi|3gp|3g2|mts|m2ts|ts|mpeg|mpg|wmv|qt)$/i;

function isVideoUpload(filename?: string, mime?: string) {
  if (mime && mime.startsWith('video/')) return true;
  return !!filename && VIDEO_EXT.test(filename);
}

/** Extract a small JPEG frame for the attachment preview (HEVC/.mov etc. that browsers can't decode). */
async function makeUploadThumbnail(srcPath: string, originalName?: string, mime?: string): Promise<string | undefined> {
  const name = originalName || path.basename(srcPath);
  if (!isVideoUpload(name, mime)) return undefined;
  const base = path.parse(path.basename(srcPath)).name;
  const thumbName = `thumb_${base}.jpg`;
  const thumbPath = path.join(UPLOADS_DIR, thumbName);
  // Autorotate is on by default (honours iPhone display-matrix / rotate tags).
  const vf = "scale='min(360,iw)':-2";
  for (const ss of [0.5, 0]) {
    try {
      const r = await ffmpeg(withCleanOutput(['-ss', String(ss), '-i', srcPath, '-an', '-frames:v', '1', '-vf', vf, '-q:v', '3', thumbPath], { sei: false }), 45_000);
      if (r.code === 0 && fs.existsSync(thumbPath)) await stripProvenance(thumbPath);
      if (r.code === 0 && fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 200) {
        return `/api/uploads/${thumbName}`;
      }
    } catch (e) {
      console.warn('thumbnail extract failed:', e);
    }
    try { if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath); } catch (_) {}
  }
  return undefined;
}


// Whop webhook needs the raw body for signature verification -> registered before express.json
app.post('/api/webhooks/whop', express.raw({ type: '*/*', limit: '2mb' }), (req: Request, res: Response) => handleWhopWebhook(req, res));

// Middleware
app.disable('x-powered-by');
// Behind nginx/caddy on the same host or a private network: real client IP + https from X-Forwarded-*.
// Default trusts only loopback/private proxies, so a directly exposed server can't be fooled by a forged
// X-Forwarded-For (which would let clients dodge the per-IP rate limits). TRUST_PROXY=0 disables, a number
// (hops) or a list of addresses/subnets overrides.
{
  const tp = (process.env.TRUST_PROXY ?? '').trim();
  if (tp !== '0') app.set('trust proxy', tp === '' ? 'loopback, linklocal, uniquelocal' : /^\d+$/.test(tp) ? Number(tp) : tp);
}
const IS_PROD = process.env.NODE_ENV === 'production';
// Production CSP for the main app (the admin panel sets its own stricter one). No inline scripts in the build;
// inline styles are used by React style props; media/images may come from our own uploads, blobs and Google avatars.
const APP_CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com", "img-src 'self' data: blob: https:", "media-src 'self' blob: data:",
  "connect-src 'self'", "frame-src 'none'", "frame-ancestors 'self'", "object-src 'none'", "base-uri 'self'",
  "form-action 'self' https://whop.com https://*.whop.com https://accounts.google.com",
].join('; ');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self), payment=(), usb=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (IS_PROD && !res.getHeader('Content-Security-Policy')) res.setHeader('Content-Security-Policy', APP_CSP);
  next();
});
// Global per-IP request budget for the API (the expensive routes have their own tighter limits below).
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/webhooks/')) return next();
  if (!rateOk(`api:${clientIp(req)}`, Number(process.env.API_RATE_PER_MIN || 600), 60_000)) {
    res.setHeader('Retry-After', '30');
    return res.status(429).json({ error: 'rate_limited', message: 'Too many requests. Please slow down.' });
  }
  next();
});
app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: true, limit: '64kb' }));

// Hidden admin panel (secret path from ADMIN_PATH; disabled = everything there behaves like any unknown URL)
// and first-party anonymous visitor counting for its stats.
mountAdmin(app, {
  getDb: () => db as any,
  saveDb,
  distDir: path.resolve(__dirname, 'admin-dist'),
  plans: PLANS,
  topups: TOPUPS,
  openrouterUsage,
  intro: {
    get: () => ({ ...starterPromoState(), price: STARTER_INTRO.price, regular: STARTER_INTRO.regular, public_visible: introPublic() }),
    set: updateIntroSettings,
  },
  referral: { stats: () => ({ ...referralStats(db as unknown as RefDb), enabled: !!introSettings().enabled }) },
  retention: {
    get: () => getRetentionSettings(db),
    set: (patch) => setRetentionSettings(db, patch),
  },
});
app.use(visitorTracker({ getDb: () => db as any, saveDb, sessionUserId: (req) => sessionUser(req)?.user_id }));

// Startup self-check: without the media Python env (faster-whisper, rembg, OpenCV) videos silently degrade
// (proportional subtitle timing, no word sync, chroma-key cut-outs) or fail at the subtitle step. Shout about it.
setTimeout(async () => {
  const r = await run(pyBin(), ['-c', 'import faster_whisper, rembg, cv2, fontTools, PIL, numpy, onnxruntime'], { timeoutMs: 60_000 });
  if (r.code !== 0) console.error(`❌ MEDIA_PYTHON (${pyBin()}) is missing the media helper packages: video generation will be broken or degraded. Install tools/requirements.txt into it. ${r.err.trim().split('\n').pop() || ''}`);
  else console.log(`✅ media helpers OK (${pyBin()})`);
}, 1000).unref?.();

// Static uploads serving (work_* folders hold intermediates/state of jobs and are not public)
// Only flat, public files of uploads/ are served: work_* folders (clean masters, intermediates) never,
// whatever the encoding or case (%77ork_, Work_, x/..%2fwork_ ...).
const blockWorkDirs = (req: Request, res: Response, next: any) => {
  let p = '';
  try { p = decodeURIComponent(req.path); } catch { return res.status(404).end(); }
  const name = p.replace(/^\/+/, '');
  if (!name || /[\/\\]/.test(name) || name.includes('..') || /^work_/i.test(name) || name.startsWith('.') || /\.(part|tmp)$/i.test(name)) return res.status(404).end();
  // opened directly, an upload is inert: no scripts, no plugins, nothing can run in our origin
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
  next();
};
app.use('/api/uploads', blockWorkDirs, express.static(UPLOADS_DIR, { dotfiles: 'deny', index: false }));
app.use('/uploads', blockWorkDirs, express.static(UPLOADS_DIR, { dotfiles: 'deny', index: false }));
app.use('/assets', express.static(path.resolve(__dirname, 'public/assets')));

// ======================= SESSIONS / RATE LIMITS =======================
const SESSION_TTL_MS = 60 * 24 * 60 * 60 * 1000; // 60 days
const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

function createSession(userId: string): string {
  const token = `nsn_${crypto.randomBytes(32).toString('hex')}`;
  db.sessions![hashToken(token)] = { user_id: userId, created_at: new Date().toISOString(), expires_at: Date.now() + SESSION_TTL_MS };
  saveDb();
  return token;
}

function bearer(req: Request): string {
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(nsn_[a-f0-9]{64})$/i);
  return m ? m[1] : '';
}

/**
 * Browser sessions live in an HttpOnly cookie (JavaScript, and therefore XSS, can't read the token). Scripts/tests
 * may still send `Authorization: Bearer nsn_...`. The cookie is SameSite=Lax and, for state-changing requests,
 * only honoured when the browser says the request came from our own origin (CSRF guard).
 */
const SESSION_COOKIE = 'nind_sid';
const isHttpsDeploy = () => /^https:/i.test(String(process.env.PUBLIC_URL || ''));
function cookieToken(req: Request): string {
  const v = parseCookies(req.headers.cookie)[SESSION_COOKIE] || '';
  return /^nsn_[a-f0-9]{64}$/.test(v) ? v : '';
}
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
function sessionToken(req: Request): string {
  const b = bearer(req);
  if (b) return b;
  const c = cookieToken(req);
  if (!c) return '';
  if (!SAFE_METHODS.has(req.method) && !sameOriginRequest(req)) return '';
  return c;
}
function setSessionCookie(req: Request, res: Response, token: string) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: 'lax', secure: req.secure || isHttpsDeploy(), path: '/', maxAge: SESSION_TTL_MS,
  });
}
function clearSessionCookie(req: Request, res: Response) {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'lax', secure: req.secure || isHttpsDeploy(), path: '/' });
}
/** Raw tokens are only put in JSON for API clients that explicitly ask (X-Nind-Token: 1); browsers get the cookie. */
const wantsToken = (req: Request) => req.headers['x-nind-token'] === '1';

/** The signed-in user of this request (server-side session; client-supplied user ids are never trusted). */
function sessionUser(req: Request): User | undefined {
  const t = sessionToken(req);
  if (!t) return undefined;
  const rec = db.sessions?.[hashToken(t)];
  if (!rec) return undefined;
  if (rec.expires_at < Date.now()) { delete db.sessions![hashToken(t)]; return undefined; }
  return db.users[rec.user_id];
}

function requireUser(req: Request, res: Response): User | undefined {
  const u = sessionUser(req);
  if (!u) { res.status(401).json({ error: 'auth_required', message: 'Please sign in again.' }); return undefined; }
  return u;
}

function dropSessionsOf(userId: string) {
  for (const [k, v] of Object.entries(db.sessions || {})) if (v.user_id === userId) delete db.sessions![k];
}

/** Simple in-memory sliding-window limiter. */
const hits: Record<string, number[]> = {};
function rateOk(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const recent = (hits[key] || []).filter((t) => now - t < windowMs);
  if (recent.length >= max) { hits[key] = recent; return false; }
  recent.push(now);
  hits[key] = recent;
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const k of Object.keys(hits)) if (!hits[k].some((t) => now - t < 24 * 3600_000)) delete hits[k];
  let changed = false;
  for (const [k, v] of Object.entries(db.sessions || {})) if (v.expires_at < now) { delete db.sessions![k]; changed = true; }
  if (changed) saveDb();
}, 3600_000).unref?.();
const clientIp = (req: Request) => String(req.ip || req.socket.remoteAddress || 'ip');

/** Referral code and device id come from the body (localStorage copy) or the first-party cookies the client sets. */
function refInputs(req: Request): { ref?: string; signals: Signals } {
  const ck = parseCookies(req.headers.cookie);
  const b = (req.body && typeof req.body === 'object') ? req.body : {};
  const ref = typeof b.ref === 'string' && b.ref ? b.ref : ck[REF_COOKIE];
  const device = typeof b.device === 'string' && b.device ? b.device : ck[DEVICE_COOKIE];
  return { ref, signals: { ip: clientIp(req), device } };
}

/** Run once for a freshly created account. Logs a counts-only line; never throws into the signup flow. */
function onNewAccount(user: User, req: Request) {
  try {
    const { ref, signals } = refInputs(req);
    ensureRefCode(db as unknown as RefDb, user);
    noteSignals(db as unknown as RefDb, user, signals);
    const r = applyReferral(db as unknown as RefDb, user, ref, signals);
    if (r.status !== 'none') console.log(`[referral] signup ${r.status}${r.reason && r.status === 'rejected' ? ` (${r.reason})` : ''}`);
  } catch (e: any) { console.error('[referral] error', e?.message); }
}
/** Existing account signs in: remember where from, so later signups can be compared with it. */
function onLogin(user: User, req: Request) {
  try { noteSignals(db as unknown as RefDb, user, refInputs(req).signals); ensureRefCode(db as unknown as RefDb, user); } catch (_) {}
}

// ======================= CREDITS =======================
// $0.01 of real OpenRouter API cost = 1 credit. Real cost is summed per video
// (usage.cost from every OpenRouter response) and charged when the job finishes.
const USD_PER_CREDIT = 0.01;
const MIN_GENERATION_CREDITS = Number(process.env.MIN_GENERATION_CREDITS || 10); // must hold at least this to start
const MIN_EDIT_CREDITS = Number(process.env.MIN_EDIT_CREDITS || 3);
const DEFAULT_SIGNUP_CREDITS = Number(process.env.WELCOME_CREDITS || 10);

/** Creator plan (any credit size) with an active subscription: unlocks the High generation level. */
function isCreator(user?: User): boolean {
  if (!user) return false;
  const active = user.subscription_status === 'active' || user.subscription_status === 'trialing';
  return active && (String(user.plan_key || '').startsWith('creator') || user.plan === 'pro' || user.plan === 'creator');
}
/** Free users and the $12.99 intro month get the moving watermark; any $20+ paid period removes it. */
function needsWatermark(user?: User): boolean {
  if (!user) return true;
  const active = user.subscription_status === 'active' || user.subscription_status === 'trialing';
  return !active || !!user.intro_period;
}

/** After an upgrade: swap the user's watermarked videos for their clean masters (new file name, so caches refresh). */
function liftWatermarks(user: User) {
  if (needsWatermark(user)) return 0;
  let n = 0;
  for (const p of Object.values(db.projects)) {
    if (p.user_id !== user.user_id || !p.watermarked || !p.clean_video) continue;
    const master = path.join(UPLOADS_DIR, `work_${path.basename(p.id)}`, path.basename(p.clean_video));
    if (!fs.existsSync(master)) continue;
    const name = `video_${path.basename(p.id)}_nw${Date.now()}.mp4`;
    try {
      fs.copyFileSync(master, path.join(UPLOADS_DIR, name));
      const old = p.video_url && p.video_url.startsWith('/api/uploads/') ? path.join(UPLOADS_DIR, path.basename(p.video_url)) : '';
      p.video_url = `/api/uploads/${name}`;
      p.watermarked = false;
      if (old && fs.existsSync(old)) fs.unlinkSync(old);
      n++;
    } catch (e: any) { console.warn('[watermark] lift failed', p.id, e?.message); }
  }
  if (n) console.log(`[watermark] removed from ${n} video(s) of ${user.user_id}`);
  return n;
}

const HIGH_LOCKED_MSG = 'High generation mode is exclusive to Creator Plan';

/** First-time buyer: never had a subscription and never used the intro price. */
function starterPromoEligible(user?: User): boolean {
  if (!user) return true; // signed-out visitors see the offer; checkout re-checks after sign-in
  return !user.ever_subscribed && !user.starter_promo_used && !user.whop_membership_id && !user.plan_key && (!user.plan || user.plan === 'free');
}

/**
 * Starter intro price ($12.99 first month) state. Admin controls `enabled` and `limit` (db.intro_settings).
 * used = distinct users whose first payment on the intro Whop price was paid (payments_log, promo:true),
 * never less than the webhook counter. The offer is live while enabled && used < limit.
 */
function introSettings() {
  if (!db.intro_settings) db.intro_settings = { enabled: true, limit: STARTER_INTRO.defaultLimit };
  return db.intro_settings;
}
/**
 * The $12.99 intro is no longer shown to everybody. A user sees it when they have an unused referral reward
 * ("unlocked"); the public first-300 offer only comes back with INTRO_OFFER_ENABLED=1. The admin toggle is the kill switch
 * for both. A referral reward is not limited by the 300-slot cap: it is earned, and rewards have their own anti-abuse caps.
 */
const introPublic = () => process.env.INTRO_OFFER_ENABLED === '1';
const introUnlocked = (user?: User) => !!user && !!introSettings().enabled && availableRewards(user) > 0 && starterPromoEligible(user);
const introForUser = (user?: User) => introUnlocked(user) || (introPublic() && starterPromoState().active && starterPromoEligible(user));
function starterPromoState() {
  const cfg = introSettings();
  const users = new Set((db.payments_log || []).filter((p) => p.promo).map((p) => p.user_id));
  const used = Math.max(users.size, db.starter_promo_count || 0);
  const limit = Math.max(0, Math.floor(Number(cfg.limit) || 0));
  const active = !!cfg.enabled && used < limit;
  return { enabled: !!cfg.enabled, active, used, limit, remaining: Math.max(0, limit - used) };
}
function updateIntroSettings(patch: { enabled?: unknown; limit?: unknown }) {
  const cfg = introSettings();
  if (typeof patch.enabled === 'boolean') cfg.enabled = patch.enabled;
  if (patch.limit !== undefined) {
    const n = Math.floor(Number(patch.limit));
    if (!Number.isFinite(n) || n < 0 || n > 1_000_000) throw new Error('bad_limit');
    cfg.limit = n;
  }
  cfg.updated_at = new Date().toISOString();
  saveDb();
  return { ...starterPromoState(), price: STARTER_INTRO.price, regular: STARTER_INTRO.regular };
}

/** The job's spending limit: never more than the user's available balance (and the level's cap). */
function budgetFor(available: number, capUsd: number) {
  return Math.max(0.01, Math.min(available * USD_PER_CREDIT, capUsd));
}

/** Lookup only: accounts are created exclusively by e-mail code / Google sign-in. */
function getOrCreateUser(userId?: string): User | undefined {
  if (!userId) return undefined;
  return db.users[userId];
}

function reservedCredits(userId: string): number {
  return Object.values(db.projects)
    .filter((p) => p.user_id === userId && (p.status === 'pending' || p.status === 'processing'))
    .reduce((sum, p) => sum + (p.credits_reserved || 0), 0);
}

function availableCredits(user: User): number {
  return Math.max(0, (user.credits || 0) - reservedCredits(user.user_id));
}

const DEFAULT_AVATAR = '/assets/profile-icon.png';

/**
 * Content-policy gate for anything that takes a user prompt. Runs BEFORE credits are reserved.
 * Returns false (and has answered the request) when the prompt or the account is blocked.
 */
async function promptAllowed(user: User, prompt: string, res: Response, kind = 'prompt'): Promise<boolean> {
  const why = restriction(user);
  if (why) { res.status(403).json({ error: 'account_restricted', message: why }); return false; }
  const v = await moderatePrompt(prompt);
  if (v.source === 'model') console.log(`[MOD] ${kind} ${v.allowed ? 'ok' : 'BLOCKED'} (${v.category}) ${v.ms}ms $${(v.usd || 0).toFixed(6)}`);
  if (v.allowed) return true;
  recordViolation(user, 'prompt', v.category);
  saveDb();
  res.status(422).json({ error: 'content_policy', category: v.category, message: POLICY_MSG });
  return false;
}

/** Local NSFW check of a just-uploaded file; deletes it and answers 422 when blocked. */
async function uploadAllowed(user: User, file: string, res: Response): Promise<boolean> {
  const v = await moderateMedia(file);
  if (v.allowed) return true;
  try { fs.unlinkSync(file); } catch { /* ignore */ }
  recordViolation(user, 'upload', 'nsfw');
  saveDb();
  res.status(422).json({ error: 'content_policy', category: 'nsfw', message: FILE_POLICY_MSG });
  return false;
}

/** API-facing user: always expose `picture` (alias of a real avatar URL). */
function publicUser(user: User, extra: Record<string, unknown> = {}) {
  const picture = user.picture || (user.avatar && user.avatar !== DEFAULT_AVATAR ? user.avatar : undefined);
  // Internal bookkeeping never leaves the server, not even to the account owner.
  const {
    mod_violations: _mv, ip_hashes: _ip, device_hashes: _dev, ref_consumed_keys: _rk, whop_membership_id: _wm,
    whop_user_id: _wu, retention_grace_until: _rg, mod_flagged: _mf, ...rest
  } = user as User & Record<string, unknown>;
  for (const k of Object.keys(rest)) if (/^(_|whop_|ip_|device_|mod_violation)/.test(k)) delete (rest as any)[k];
  return {
    ...rest,
    is_creator: isCreator(user),
    retention_days: retentionDaysFor(user, getRetentionSettings(db)),
    picture: picture || undefined,
    avatar: user.avatar || picture || DEFAULT_AVATAR,
    ...extra,
  };
}

function chargeProject(project: Project, cost: CostTracker) {
  const credits = Math.ceil(Math.round(cost.usd * 1e6) / 1e6 / USD_PER_CREDIT);
  project.cost_usd = Math.round(((project.cost_usd || 0) + cost.usd) * 1e6) / 1e6;
  if (cost.usd > 0) {
    if (!db.api_cost_log) db.api_cost_log = [];
    db.api_cost_log.push({ at: new Date().toISOString(), usd: Math.round(cost.usd * 1e6) / 1e6, project_id: project.id, user_id: project.user_id });
    if (db.api_cost_log.length > 100_000) db.api_cost_log.splice(0, db.api_cost_log.length - 100_000);
  }
  project.credits_charged = (project.credits_charged || 0) + credits;
  project.cost_breakdown = [...(project.cost_breakdown || []), ...cost.items];
  project.credits_reserved = 0;
  const user = project.user_id ? db.users[project.user_id] : undefined;
  if (user) {
    user.credits = Math.max(0, (user.credits || 0) - credits);
    if (user.sub_credits) user.sub_credits = Math.max(0, Math.min(user.credits, user.sub_credits - credits));
  }
  console.log(`[CREDITS] ${project.id}: $${cost.usd.toFixed(4)} -> ${credits} credits; user ${project.user_id} balance ${user?.credits}`);
  saveDb();
}

// ======================= JOB QUEUE =======================
// Rendering is CPU/RAM heavy (ffmpeg, whisper, OpenCV): run at most MAX_CONCURRENT_JOBS at once, queue the rest.
const MAX_CONCURRENT_JOBS = Math.max(1, Number(process.env.MAX_CONCURRENT_JOBS || 2));
const MAX_JOBS_PER_USER = Math.max(1, Number(process.env.MAX_JOBS_PER_USER || 2));
let runningJobs = 0;
const jobQueue: Array<() => Promise<void>> = [];
function enqueueJob(fn: () => Promise<void>) {
  jobQueue.push(fn);
  pumpJobs();
}
function pumpJobs() {
  while (runningJobs < MAX_CONCURRENT_JOBS && jobQueue.length) {
    const fn = jobQueue.shift()!;
    runningJobs++;
    Promise.resolve()
      .then(fn)
      .catch((e) => console.error('[queue] job crashed:', e))
      .finally(() => { runningJobs--; pumpJobs(); });
  }
}
function activeJobsOf(userId: string) {
  return Object.values(db.projects).filter((p) => p.user_id === userId && (p.status === 'pending' || p.status === 'processing')).length;
}

/** After a restart nothing is rendering any more: release reservations and mark interrupted jobs. */
function recoverInterruptedJobs() {
  let n = 0;
  for (const p of Object.values(db.projects)) {
    if (p.status !== 'pending' && p.status !== 'processing') continue;
    n++;
    p.credits_reserved = 0;
    p.updated_at = new Date().toISOString();
    if (p.video_url) {
      // an interrupted edit keeps the previous, working video
      p.status = 'completed';
      p.progress = 100;
      p.error_message = 'Edit was interrupted by a server restart. Please try again.';
    } else {
      p.status = 'failed';
      p.error = 'interrupted';
      p.error_message = 'Generation was interrupted by a server restart. Please try again (no credits were charged for the unfinished part).';
    }
  }
  if (n) { console.warn(`[startup] ${n} interrupted job(s) marked as failed/restored`); saveDb(); }
}
recoverInterruptedJobs();
try { const n = backfillRefCodes(db as unknown as RefDb); if (n) { console.log(`[referral] invite codes created for ${n} existing account(s)`); saveDb(); } } catch (e: any) { console.error('[referral] backfill failed', e?.message); }

// Video Generation Worker
async function processVideoGeneration(projectId: string, isModification = false, modificationPrompt = '', budgetUsd?: number, editAttachments: string[] = [], opts?: { stub?: string }) {
  const project = db.projects[projectId];
  if (!project) return;
  const workDir = path.join(UPLOADS_DIR, `work_${projectId}`);
  if (!fs.existsSync(workDir)) fs.mkdirSync(workDir, { recursive: true });
  const cost = newCostTracker(budgetUsd);

  const updateProgress = (pct: number, msg: string) => {
    project.progress = Math.min(99, pct);
    project.progress_message = msg;
    project.status = 'processing';
    project.updated_at = new Date().toISOString();
    saveDb();
  };

  try {
    const lang = project.language || 'auto';
    const ru = String(lang).toLowerCase().startsWith('ru');
    const stamp = isModification ? '_' + Date.now() : '';
    const finalVideoName = `video_${projectId}${stamp}.mp4`;
    const posterName = `poster_${projectId}${stamp}.jpg`;
    const outVideo = path.join(UPLOADS_DIR, finalVideoName);
    const outPoster = path.join(UPLOADS_DIR, posterName);
    // References were checked for ownership when the job was created; resolve them again as flat files of uploads/
    // only (never work_ folders or anything outside), so an old/tampered project record can't reach other files.
    const toLocal = (u: string) => {
      const name = String(u || '').replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0].split('/').pop() || '';
      if (!name || /^work_/i.test(name)) return '';
      return safeUploadPath(UPLOADS_DIR, name) || '';
    };
    const isFile = (p: string) => { try { return !!p && fs.statSync(p).isFile(); } catch { return false; } };
    const attached = (project.product_images || [])
      .filter((u) => typeof u === 'string')
      .map(toLocal)
      .filter(isFile);
    let audioFile = '';
    let handled = false;

    if (isModification && testHooksEnabled() && opts?.stub === 'copy') {
      // Local $0 test hook: copy the predecessor's files, no paid APIs.
      const pred = project.modified_from ? db.projects[project.modified_from] : undefined;
      updateProgress(20, 'Applying edits to video...');
      await new Promise((r) => setTimeout(r, 2500));
      const predVideo = pred?.video_url ? safeUploadPath(UPLOADS_DIR, pred.video_url) : null;
      const predPoster = pred?.poster_url ? safeUploadPath(UPLOADS_DIR, pred.poster_url) : null;
      if (predVideo && fs.existsSync(predVideo)) fs.copyFileSync(predVideo, outVideo);
      else {
        const { execFileSync } = await import('child_process');
        execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=black:s=720x1280:d=1', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', outVideo], { stdio: 'ignore' });
      }
      if (predPoster && fs.existsSync(predPoster)) fs.copyFileSync(predPoster, outPoster);
      else {
        const { execFileSync } = await import('child_process');
        execFileSync('ffmpeg', ['-y', '-i', outVideo, '-frames:v', '1', '-q:v', '3', outPoster], { stdio: 'ignore' });
      }
      project.title = pred?.title || project.title;
      project.aspect = pred?.aspect || project.aspect;
      project.duration = pred?.duration || project.duration;
      project.watermarked = false;
      project.clean_video = undefined;
      handled = true;
    }

    if (handled) {
      // test stub already wrote the output files
    } else if (project.kind === 'source' && !isModification) {
      // user's own footage: real editing on top of it
      const src = project.source_video_url ? toLocal(project.source_video_url) : '';
      if (!src || !isFile(src)) throw new Error('Uploaded video not found — please upload it again.');
      const r = await runSourceEdit({ sourceFile: src, prompt: project.prompt, level: project.level, style: project.style, voice: project.voice, workDir, outVideo, outPoster, cost, onProgress: updateProgress, ru });
      project.source_state = r.state;
      project.style = r.state.style;
      project.words = r.state.words;
      project.title = r.title;
      project.aspect = r.state.aspect || '9:16';
      project.duration = r.state.duration;
      project.format = project.aspect === '16:9' || r.state.duration > 300 ? 'long' : 'short';
      project.edit_notes = r.notes;
      audioFile = r.state.translated?.dubAudio || r.state.audio;
    } else if (project.kind === 'source' && isModification && project.source_state) {
      const r = await applySourceEdit({ state: project.source_state, request: modificationPrompt, workDir, outVideo, outPoster, cost, onProgress: updateProgress, ru, voice: project.voice });
      project.source_state = r.state;
      project.style = r.state.style;
      project.edit_notes = r.notes;
      project.edit_summary = r.summary;
      audioFile = r.state.translated?.dubAudio || r.state.audio;
    } else if (isModification && project.scenes?.length) {
      // structured edit: only the requested change, existing assets/voice/timings reused
      const r = await applyCreatedEdit({
        project: { scenes: project.scenes as any, words: project.words || [], full_script: project.full_script || '', style: project.style, level: project.level, voice: project.voice, language: lang, format_id: project.format_id, prompt: project.prompt, aspect: project.aspect },
        request: modificationPrompt, attachments: editAttachments, workDir, outVideo, outPoster, cost, onProgress: updateProgress, ru,
      });
      project.scenes = r.scenes;
      project.words = r.words;
      project.full_script = r.full_script;
      project.style = r.style;
      if ((r as any).voice) project.voice = (r as any).voice;
      project.edit_notes = r.notes;
      project.edit_summary = r.summary;
      audioFile = r.audioFile;
    } else if ((project.target_seconds || 0) >= 150) {
      // long / chaptered video (usually horizontal 16:9)
      const result = await runLongVideoPipeline({
        projectId, prompt: project.prompt, language: lang, format: project.format_id || 'auto', workDir, outVideo, outPoster,
        voice: project.voice, level: project.level, style: project.style, attachedImages: attached, onProgress: updateProgress, cost,
        aspect: project.aspect || '16:9', targetSeconds: project.target_seconds!,
      });
      project.scenes = result.scenes;
      project.full_script = result.full_script;
      project.words = result.words;
      project.title = result.title;
      project.chapters = result.chapters;
      project.description = result.description;
      project.duration = result.duration;
      audioFile = result.audioFile;
    } else {
      const result = await runVideoPipeline({
        aspect: project.aspect,
        projectId,
        prompt: project.prompt,
        language: lang,
        format: project.format_id || 'auto',
        workDir, outVideo, outPoster,
        voice: project.voice,
        level: project.level,
        style: project.style,
        attachedImages: attached,
        onProgress: updateProgress,
        cost,
      });
      project.scenes = result.scenes;
      project.full_script = result.full_script;
      project.words = result.words;
      project.title = result.title;
      audioFile = result.audioFile;
    }

    // Free users and the $12.99 intro month: burn the moving nind watermark into the delivered file.
    // The clean master stays in work_<id>/ so an upgrade can swap it in later (liftWatermarks).
    const owner = project.user_id ? db.users[project.user_id] : undefined;
    if (!handled && needsWatermark(owner) && fs.existsSync(outVideo)) {
      updateProgress(99, ru ? 'Финальная обработка…' : 'Finishing…');
      const master = path.join(workDir, `clean_${finalVideoName}`);
      fs.renameSync(outVideo, master);
      try { await burnWatermark(master, outVideo); }
      catch (e) { try { await burnWatermark(master, outVideo); } catch (e2) { try { fs.unlinkSync(outVideo); } catch (_) {} throw e2; } }
      project.watermarked = true;
      project.clean_video = path.basename(master);
    } else {
      project.watermarked = false;
      project.clean_video = undefined;
    }
    project.video_url = `/api/uploads/${finalVideoName}`;
    project.poster_url = `/api/uploads/${posterName}`;
    const voiceName = `voiceover_${projectId}.mp3`;
    try { if (audioFile) { fs.copyFileSync(audioFile, path.join(UPLOADS_DIR, voiceName)); project.audio_url = `/api/uploads/${voiceName}`; } } catch (_) {}
    project.error = undefined;
    project.error_message = undefined;
    chargeProject(project, cost);
    project.progress = 100;
    project.status = 'completed';
    project.progress_message = ru ? 'Готово!' : 'Ready!';
    project.completed_at = new Date().toISOString();
    project.updated_at = project.completed_at;
    saveDb();
    if (isModification && project.modified_from && project.modified_from !== project.id) {
      retireReplacedProject(project.modified_from, project.id);
    }
  } catch (err: any) {
    console.error(`Error in video generation for ${projectId}:`, err);
    // API money already spent is still charged (real cost only)
    chargeProject(project, cost);
    // shown to the user: no server paths, keys or multi-line tool output (full detail stays in the server log)
    const why = userSafeError(err?.message || err, [UPLOADS_DIR, __dirname]);
    if (isModification && project.video_url) {
      // a failed edit keeps the previous, working video
      project.status = 'completed';
      project.progress = 100;
      project.edit_notes = [`Edit failed: ${why}`];
      project.error_message = `Edit failed: ${why}`;
    } else {
      project.status = 'failed';
      project.error = why;
      project.error_message = `Generation failed: ${why}`;
    }
    saveDb();
  }
}

// ======================= API ROUTES =======================

// Base Health Check
app.get('/api/health', (_req: Request, res: Response) => { res.setHeader('Cache-Control', 'no-store'); res.json({ ok: true }); });
app.get('/api', (_req: Request, res: Response) => {
  res.json({ message: 'nind ai API', status: 'ok' });
});

// Auth & Session Endpoints
// Accounts are created only through a verified e-mail code or Google sign-in.
// The old guest/login/register shortcuts (no verification) are gone.
const goneAuth = (_req: Request, res: Response) => res.status(410).json({ error: 'gone', message: 'Please sign in with your e-mail code or Google.' });
app.post('/api/auth/session', goneAuth);
app.post('/api/auth/register', goneAuth);
app.post('/api/auth/login', goneAuth);

app.get('/api/auth/me', (req: Request, res: Response) => {
  const user = requireUser(req, res);
  if (!user) return;
  res.json({ user: publicUser(user, { available_credits: availableCredits(user) }) });
});

// Confirmation OTP codes storage
const authCodes: Record<string, { code: string; expires_at: number; mode: string; attempts: number }> = {};
const CODE_MAX_ATTEMPTS = 5;

/** Universal dev code 123456 / code in the response: local development only, never on an https deployment. */
function devAuthCodes() {
  // All three must hold: explicitly switched on, not production, not an https deployment.
  const httpsDeploy = /^https:\/\//i.test(process.env.PUBLIC_URL || '');
  return !httpsDeploy && process.env.DEV_AUTH_CODES === '1' && process.env.NODE_ENV !== 'production';
}

/** Welcome credits once per real mailbox: not again after deleting the account or via +tags/dots aliases. */
const emailMark = (email: string) => crypto.createHash('sha256').update(`nind-email:${canonicalEmail(email)}`).digest('hex').slice(0, 32);
function welcomeCreditsFor(email: string, newUserId: string): number {
  const mark = emailMark(email);
  if ((db as any).deleted_email_marks?.[mark]) return 0;
  const canon = canonicalEmail(email);
  const dup = Object.values(db.users).some((u) => u.user_id !== newUserId && u.email && canonicalEmail(u.email) === canon);
  return dup ? 0 : DEFAULT_SIGNUP_CREDITS;
}

function mailTransport() {
  if (!smtpReady()) return null;
  return import('nodemailer').then(({ default: nodemailer }) => {
    const port = Number(process.env.SMTP_PORT || 587);
    return nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  });
}

async function sendLoginCodeMail(email: string, code: string): Promise<boolean> {
  const tp = mailTransport();
  if (!tp) return false;
  try {
    const transporter = await tp;
    const from = process.env.MAIL_FROM || process.env.SUPPORT_FROM || process.env.SMTP_USER || 'no-reply@nind.pro';
    await transporter.sendMail({
      from,
      to: email,
      subject: `${code} is your nind ai code`,
      text: `Your nind ai confirmation code is ${code}\n\nIt expires in 15 minutes. If you didn't request it, just ignore this e-mail.\n\nnind ai — https://nind.pro`,
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111"><p>Your <b>nind ai</b> confirmation code:</p><p style="font-size:28px;font-weight:700;letter-spacing:4px">${code}</p><p>It expires in 15 minutes. If you didn't request it, just ignore this e-mail.</p></div>`,
    });
    return true;
  } catch (e: any) {
    console.error('[auth] code e-mail failed:', e?.message || e);
    return false;
  }
}

app.post('/api/auth/send-code', async (req: Request, res: Response) => {
  const { email, mode = 'signup' } = req.body || {};
  const normalized = String(email || '').toLowerCase().trim();
  if (!normalized || normalized.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    return res.status(400).json({ error: 'Valid email is required' });
  }
  if (!rateOk(`code:${normalized}`, 5, 15 * 60_000) || !rateOk(`codeip:${clientIp(req)}`, 20, 60 * 60_000)) {
    return res.status(429).json({ error: 'Too many codes requested. Please wait a few minutes.' });
  }

  const code = crypto.randomInt(100000, 1000000).toString();
  authCodes[normalized] = { code, expires_at: Date.now() + 15 * 60 * 1000, mode: String(mode), attempts: 0 };

  const dev = devAuthCodes();
  if (dev) {
    console.log(`[AUTH] Confirmation code for ${normalized}: ${code}`);
    return res.json({ success: true, message: `Confirmation code sent to ${normalized}`, code });
  }
  const sent = await sendLoginCodeMail(normalized, code);
  if (!sent) {
    delete authCodes[normalized];
    return res.status(503).json({ error: 'We could not send the e-mail right now. Please try again or continue with Google.' });
  }
  res.json({ success: true, message: `Confirmation code sent to ${normalized}` });
});

app.post('/api/auth/verify-code', (req: Request, res: Response) => {
  const { email, code, mode = 'signup' } = req.body || {};
  if (!email || !code || typeof email !== 'string' || typeof code !== 'string' || email.length > 200 || code.length > 20) {
    return res.status(400).json({ error: 'Email and code are required' });
  }
  if (!rateOk(`verifyip:${clientIp(req)}`, 30, 15 * 60_000)) {
    return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes.' });
  }

  const normalized = String(email).toLowerCase().trim();
  // Per-mailbox guess budget across all IPs: 5 attempts per code and at most 15 wrong guesses a day, so a
  // distributed attacker can't brute-force the 6-digit code by requesting fresh codes.
  if ((hits[`verifyfail:${normalized}`] || []).filter((t) => Date.now() - t < 24 * 3600_000).length >= 15) {
    delete authCodes[normalized];
    return res.status(429).json({ error: 'Too many wrong codes for this e-mail. Please try again tomorrow or continue with Google.' });
  }
  const entry = authCodes[normalized];
  const given = String(code).trim();
  const codeOk = !!entry && entry.expires_at > Date.now() && given.length === entry.code.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(entry.code));
  const isValid = (devAuthCodes() && given === '123456') || codeOk;

  if (!isValid) {
    rateOk(`verifyfail:${normalized}`, 1000, 24 * 3600_000);
    if (entry && ++entry.attempts >= CODE_MAX_ATTEMPTS) delete authCodes[normalized];
    return res.status(400).json({ error: 'Invalid or expired confirmation code' });
  }

  delete authCodes[normalized];

  let user = Object.values(db.users).find((u) => (u.email || '').toLowerCase() === normalized);

  if (!user) {
    const userId = `usr_${crypto.randomBytes(6).toString('hex')}`;
    user = {
      user_id: userId,
      id: userId,
      username: normalized.split('@')[0] || 'Creator',
      email: normalized,
      name: normalized.split('@')[0] || 'Creator',
      avatar: '/assets/profile-icon.png',
      role: 'creator',
      credits: welcomeCreditsFor(normalized, userId),
      created_at: new Date().toISOString(),
    };
    db.users[userId] = user;
    onNewAccount(user, req); // referral counts only here: a NEW account created through the link
    saveDb();
  } else {
    onLogin(user, req);
    saveDb();
  }

  const token = createSession(user.user_id);
  setSessionCookie(req, res, token);
  const expose = wantsToken(req);
  res.json({
    success: true,
    user: publicUser(user, expose ? { token } : {}),
    ...(expose ? { token } : {}),
    message: mode === 'signup' ? 'Account created successfully' : 'Welcome back!',
  });
});

app.post('/api/auth/logout', (req: Request, res: Response) => {
  // Logout works even without a same-origin header (worst case a third party signs you out), and always clears the cookie.
  for (const t of [bearer(req), cookieToken(req)]) {
    if (t && db.sessions?.[hashToken(t)]) { delete db.sessions[hashToken(t)]; saveDb(); }
  }
  clearSessionCookie(req, res);
  res.json({ success: true, message: 'Logged out' });
});

/** Sign out everywhere: revokes every session of this account (e.g. after a lost device). */
app.post('/api/auth/logout-all', (req: Request, res: Response) => {
  const user = requireUser(req, res);
  if (!user) return;
  dropSessionsOf(user.user_id);
  saveDb();
  clearSessionCookie(req, res);
  res.json({ success: true });
});

/**
 * One-time move of a pre-cookie browser session (token kept in localStorage) into the HttpOnly cookie.
 * Requires the token in the Authorization header and a same-origin request; the client deletes its copy afterwards.
 */
app.post('/api/auth/migrate', (req: Request, res: Response) => {
  if (!sameOriginRequest(req)) return res.status(403).json({ error: 'forbidden' });
  const t = bearer(req);
  const rec = t ? db.sessions?.[hashToken(t)] : undefined;
  if (!t || !rec || rec.expires_at < Date.now() || !db.users[rec.user_id]) return res.status(401).json({ error: 'auth_required' });
  setSessionCookie(req, res, t);
  res.json({ success: true });
});

/** Removes a project's rendered files and its work folder. Skips files still used by another live project. */
function removeProjectFiles(p: Project) {
  const root = path.resolve(UPLOADS_DIR);
  const keep = liveFileNames(db as any, p.id);
  for (const u of projectFileUrls(p)) {
    const dest = safeUploadPath(UPLOADS_DIR, u);
    if (!dest || keep.has(path.basename(dest))) continue;
    try { if (dest.startsWith(root + path.sep) && fs.existsSync(dest) && !fs.lstatSync(dest).isSymbolicLink()) fs.unlinkSync(dest); } catch (_) {}
  }
  const work = safeWorkDir(UPLOADS_DIR, p.id);
  if (work) { try { fs.rmSync(work, { recursive: true, force: true }); } catch (_) {} }
  const voice = safeUploadPath(UPLOADS_DIR, `voiceover_${path.basename(p.id)}.mp3`);
  if (voice && !keep.has(path.basename(voice))) {
    try { if (fs.existsSync(voice) && !fs.lstatSync(voice).isSymbolicLink()) fs.unlinkSync(voice); } catch (_) {}
  }
}

function presentProject(p: Project, user?: User) {
  const liveAt = Date.parse(db.retention_live_at || '') || undefined;
  return annotateProject(p, user, getRetentionSettings(db), Date.now(), Number.isFinite(liveAt) ? liveAt : undefined);
}

function testHooksEnabled(): boolean {
  const httpsDeploy = /^https:\/\//i.test(process.env.PUBLIC_URL || '');
  return !httpsDeploy && process.env.NIND_TEST_HOOKS === '1';
}

function cloneJson<T>(v: T): T {
  if (v == null) return v;
  return JSON.parse(JSON.stringify(v));
}

function rewriteWorkPaths(value: unknown, oldId: string, newId: string): unknown {
  const from = `work_${oldId}`;
  const to = `work_${newId}`;
  if (typeof value === 'string') return value.includes(from) ? value.split(from).join(to) : value;
  if (Array.isArray(value)) return value.map((x) => rewriteWorkPaths(x, oldId, newId));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = rewriteWorkPaths(v, oldId, newId);
    return out;
  }
  return value;
}

/** Follow replaced_by when the requested id was retired after a successful edit. */
function resolveLiveProject(id: string): Project | undefined {
  let p = db.projects[id];
  const seen = new Set<string>();
  while (p && !isLiveProject(p) && p.replaced_by && !seen.has(p.id)) {
    seen.add(p.id);
    p = db.projects[p.replaced_by];
  }
  return p && isLiveProject(p) ? p : undefined;
}

function hasLiveSuccessor(id: string): boolean {
  return Object.values(db.projects).some((p) => isLiveProject(p) && p.modified_from === id && p.id !== id && p.status !== 'failed');
}

/** After a successful edit: drop the old version's files (shared assets kept) and mark it deleted. Billing fields stay. */
function retireReplacedProject(oldId: string, newId: string) {
  if (!oldId || !newId || oldId === newId) return;
  const old = db.projects[oldId];
  const newer = db.projects[newId];
  if (!old || !isLiveProject(old) || !newer || newer.status !== 'completed') return;
  old.replaced_by = newId;
  const result = expireProject(old, db as any, UPLOADS_DIR, false);
  console.log(`[retention] retired predecessor: files=${result.files} shared=${result.shared}`);
  saveDb();
}

function liveUserProjects(userId: string): Project[] {
  return Object.values(db.projects)
    .filter((p) => {
      if (p.user_id !== userId || !isLiveProject(p)) return false;
      // A failed edit must not hide or replace the original; omit it from the library.
      if (p.status === 'failed' && p.modified_from && p.modified_from !== p.id && isLiveProject(db.projects[p.modified_from])) return false;
      if (hasLiveSuccessor(p.id)) return false;
      return true;
    })
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
}

// Account deletion: user, sessions, videos and their files.
app.delete('/api/auth/me', (req: Request, res: Response) => {
  const user = requireUser(req, res);
  if (!user) return;
  const busy = Object.values(db.projects).some((p) => p.user_id === user.user_id && (p.status === 'processing' || p.status === 'pending'));
  if (busy) return res.status(409).json({ error: 'busy', message: 'Wait until your videos finish rendering, then try again.' });
  for (const p of Object.values(db.projects)) {
    if (p.user_id !== user.user_id) continue;
    removeProjectFiles(p);
    delete db.projects[p.id];
  }
  dropSessionsOf(user.user_id);
  if (user.email) { const d = ((db as any).deleted_email_marks ||= {}); d[emailMark(user.email)] = new Date().toISOString().slice(0, 10); }
  delete db.users[user.user_id];
  saveDb();
  clearSessionCookie(req, res);
  res.json({ success: true });
});

function findOrCreateGoogleUser(profile: GoogleProfile, req?: Request): User {
  const email = profile.email.toLowerCase().trim();
  let user = Object.values(db.users).find((u) => (u.email || '').toLowerCase() === email);
  if (user) {
    mergeGoogleProfile(user, profile);
    if (req) onLogin(user, req);
    saveDb();
    return user;
  }
  const userId = `usr_${crypto.randomBytes(6).toString('hex')}`;
  const username = (profile.name || email.split('@')[0] || 'Creator').replace(/\s+/g, '').slice(0, 30) || 'Creator';
  const pic = profile.picture || profile.avatar;
  user = {
    user_id: userId,
    id: userId,
    username,
    email,
    name: profile.name || email.split('@')[0] || 'Creator',
    avatar: pic || DEFAULT_AVATAR,
    picture: pic,
    role: 'creator',
    credits: welcomeCreditsFor(email, userId),
    created_at: new Date().toISOString(),
    authProvider: 'google',
  };
  db.users[userId] = user;
  if (req) onNewAccount(user, req);
  saveDb();
  return user;
}

app.get('/api/auth/google/start', (req: Request, res: Response) => {
  startGoogleAuth(req, res, authOrigin(req, publicUrl(req)));
});

app.get('/api/auth/google/callback', async (req: Request, res: Response) => {
  await handleGoogleCallback(req, res, authOrigin(req, publicUrl(req)), (profile) => {
    const user = findOrCreateGoogleUser(profile, req);
    const token = createSession(user.user_id);
    return { user: publicUser(user), token };
  });
});

const completeGoogle = (req: Request, res: Response) =>
  consumeGoogleTicket(req, res, (token) => setSessionCookie(req, res, token), wantsToken(req));
app.get('/api/auth/google/complete', completeGoogle);
app.post('/api/auth/google/complete', completeGoogle);

// Formats List
app.get('/api/formats', (_req: Request, res: Response) => {
  const formats = [
    {
      id: 'auto',
      name: 'Авто-определение',
      name_en: 'Auto Detect',
      description: 'AI сам определит наилучший стиль и формат для вашей идеи',
      badge: 'Smart AI',
      icon: 'Sparkles',
    },
    {
      id: 'universal_source_edit',
      name: 'Монтаж с субтитрами',
      name_en: 'Universal Montage',
      description: 'Динамичный монтаж вашего видео со стильными субтитрами и акцентами',
      badge: 'Popular',
      icon: 'Video',
    },
    {
      id: 'kinetic_typography',
      name: 'Кинетическая типографика',
      name_en: 'Kinetic Typography',
      description: 'Крупный анимированный текст в стиле Apple Keynote',
      badge: 'Trending',
      icon: 'Type',
    },
    {
      id: 'product_advertisement',
      name: 'Реклама продукта',
      name_en: 'Product Ad',
      description: 'Эффектная презентация товара с 3D-анимацией и карточками',
      badge: 'Business',
      icon: 'ShoppingBag',
    },
    {
      id: 'device_mockup',
      name: 'iPhone 16 Мокап',
      name_en: 'iPhone 16 Mockup',
      description: 'Демонстрация интерфейса или медиа на экране смартфона',
      badge: '3D Render',
      icon: 'Smartphone',
    },
    {
      id: 'ai_story',
      name: 'AI История',
      name_en: 'AI Story',
      description: 'Захватывающий сторителлинг с озвучкой и кинематографичными кадрами',
      badge: 'Creative',
      icon: 'Film',
    },
    {
      id: 'gameplay_clip',
      name: 'Split-screen Геймплей',
      name_en: 'Gameplay Clip',
      description: 'Видео с реакцией или историей поверх фонового геймплея (Minecraft/Parkour)',
      badge: 'Shorts',
      icon: 'Gamepad2',
    },
  ];
  res.json({ formats });
});

// Video Generation
app.post('/api/video/generate', async (req: Request, res: Response) => {
  const {
    prompt,
    format_id = 'auto',
    language = 'en',
    source_video_url,
    logo_url,
    product_images,
    subtitle_style = 'style_a',
    level: rawLevel,
    voice,
    style,
  } = req.body;
  const level = normLevel(rawLevel);
  const cfg = levelCfg(level);

  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: 'Prompt is required' });
  }

  if (prompt.length > 4000) return res.status(400).json({ error: 'Prompt is too long (max 4000 characters).' });
  const isRussian = String(language).toLowerCase().startsWith('ru');
  const targetUser = requireUser(req, res);
  if (!targetUser) return;
  // Small, plain inputs only (they are stored on the project and passed to the media tools).
  const shortStr = (v: unknown, max: number, re = /^[\w .,:+\-()/]*$/u) => (typeof v === 'string' && v.length <= max && re.test(v) ? v : undefined);
  if (language !== undefined && !shortStr(language, 16, /^(auto|[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})?)$/)) return res.status(400).json({ error: 'invalid_language' });
  if (format_id !== undefined && !shortStr(format_id, 40, /^[\w-]*$/)) return res.status(400).json({ error: 'invalid_format' });
  if (subtitle_style !== undefined && !shortStr(subtitle_style, 40, /^[\w-]*$/)) return res.status(400).json({ error: 'invalid_subtitle_style' });
  if (voice !== undefined && voice !== null && !shortStr(voice, 60, /^[\w .:+-]*$/)) return res.status(400).json({ error: 'invalid_voice' });
  // Files must be this user's own uploads.
  const notFound = () => res.status(400).json({ error: 'file_not_found', message: isRussian ? 'Загруженный файл не найден — загрузите его заново.' : 'Uploaded file not found — please upload it again.' });
  let srcLocal: string | null = null;
  if (source_video_url) { srcLocal = ownedUploadPath(targetUser.user_id, source_video_url); if (!srcLocal) return notFound(); }
  let logoLocal: string | null = null;
  if (logo_url) { logoLocal = ownedUploadPath(targetUser.user_id, logo_url); if (!logoLocal) return notFound(); }
  const imageLocals: string[] = [];
  if (product_images !== undefined && product_images !== null) {
    if (!Array.isArray(product_images) || product_images.length > 20) return res.status(400).json({ error: 'too_many_files' });
    for (const u of product_images) { const p = ownedUploadPath(targetUser.user_id, u); if (!p) return notFound(); imageLocals.push(p); }
  }
  const safeStyle = sanitizeStyle(style);
  if (level === 'high' && !isCreator(targetUser)) {
    return res.status(403).json({ error: 'creator_required', message: HIGH_LOCKED_MSG });
  }
  if (!rateOk(`gen:${targetUser.user_id}`, 20, 60 * 60_000)) {
    return res.status(429).json({ error: 'rate_limited', message: 'Too many videos started in the last hour. Please wait a bit.' });
  }
  if (activeJobsOf(targetUser.user_id) >= MAX_JOBS_PER_USER) {
    return res.status(429).json({ error: 'busy', message: `You already have ${MAX_JOBS_PER_USER} videos rendering. Wait for one to finish.` });
  }

  // Real cost is charged after rendering ($0.01 = 1 credit); to start, the user must hold
  // enough credits to cover a typical video.
  const available = availableCredits(targetUser);
  if (available < MIN_GENERATION_CREDITS) {
    return res.status(402).json({
      error: 'Insufficient credits',
      message: isRussian
        ? `Недостаточно кредитов: нужно минимум ${MIN_GENERATION_CREDITS}, доступно ${available}.`
        : `Not enough credits: at least ${MIN_GENERATION_CREDITS} needed to create a video, you have ${available}.`,
      required: MIN_GENERATION_CREDITS,
      current: available,
    });
  }

  // Content policy before any credits are reserved: a blocked prompt is never charged.
  // (Runs after the cheap balance check so empty accounts don't cost a moderation call.)
  if (!(await promptAllowed(targetUser, prompt, res, 'generate'))) return;

  // Format: short vertical by default; long-form horizontal only when the prompt asks for it.
  // Uploads: decided from the footage (orientation/length) + the prompt.
  let capUsd = cfg.capUsd;
  let fmt: { format: 'short' | 'long'; aspect: '9:16' | '16:9'; target_seconds: number | null; reason: string };
  if (source_video_url) {
    let probe = { w: 0, h: 0, duration: 0 };
    try {
      if (srcLocal) probe = await probeVideo(srcLocal);
    } catch { /* decided again in the worker */ }
    const lay = decideSourceLayout(probe, prompt);
    const mins = (lay.cutTo || lay.maxSeconds || 0) / 60;
    fmt = { format: lay.aspect === '16:9' || (lay.cutTo || lay.maxSeconds) > 300 ? 'long' : 'short', aspect: lay.aspect, target_seconds: lay.cutTo, reason: lay.reason };
    if (mins > 2) capUsd = cfg.capUsd * Math.min(25, mins / 2); // edits of long footage scale with length
  } else {
    const plan = planCreation(prompt);
    fmt = { format: plan.format, aspect: plan.aspect, target_seconds: plan.target_seconds, reason: plan.reason };
    if (plan.chaptered) {
      const est = estimateCreation(plan, level);
      console.log(`[FORMAT] ${plan.reason}; estimate $${est.usd} (${est.credits} credits, min ${est.minCredits}), ${est.chapters} chapters, ~${est.scenes} scenes`);
      if (available < est.minCredits) {
        return res.status(402).json({
          error: 'Insufficient credits',
          message: isRussian
            ? `Недостаточно кредитов для видео на ~${est.minutes} мин: нужно примерно ${est.credits} кредитов (минимум ${est.minCredits}, чтобы начать), доступно ${available}. Выберите длительность покороче или пополните баланс.`
            : `Not enough credits for a ~${est.minutes}-minute video: it needs about ${est.credits} credits (at least ${est.minCredits} to start), you have ${available}. Choose a shorter length or top up.`,
          required: est.minCredits,
          estimated: est.credits,
          current: available,
          format: plan.format,
          target_seconds: plan.target_seconds,
        });
      }
      capUsd = Math.max(cfg.capUsd, est.usd * 1.3);
    }
  }

  // the probe above is async: re-check the balance now so parallel requests can't spend the same credits twice
  const availableNow = availableCredits(targetUser);
  if (availableNow < MIN_GENERATION_CREDITS || activeJobsOf(targetUser.user_id) >= MAX_JOBS_PER_USER) {
    return res.status(402).json({ error: 'Insufficient credits', message: `Not enough free credits right now (${availableNow} available).`, required: MIN_GENERATION_CREDITS, current: availableNow });
  }
  const projectId = `proj_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const budgetUsd = budgetFor(availableNow, capUsd);
  const newProject: Project = {
    id: projectId,
    user_id: targetUser.user_id,
    credits_reserved: Math.ceil(budgetUsd / USD_PER_CREDIT),
    format: fmt.format,
    aspect: fmt.aspect,
    target_seconds: fmt.target_seconds,
    format_reason: fmt.reason,
    level,
    voice: typeof voice === 'string' ? voice : undefined,
    style: safeStyle,
    kind: source_video_url ? 'source' : 'create',
    prompt,
    format_id,
    language,
    status: 'pending',
    progress: 5,
    progress_message: isRussian ? 'В очереди на генерацию...' : 'Queued for generation...',
    source_video_url: srcLocal ? uploadRef(srcLocal) : undefined,
    logo_url: logoLocal ? uploadRef(logoLocal) : undefined,
    product_images: imageLocals.length ? imageLocals.map(uploadRef) : undefined,
    subtitle_style,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  db.projects[projectId] = newProject;
  saveDb();

  // Run generation in background
  enqueueJob(() => processVideoGeneration(projectId, false, '', budgetUsd));

  res.json({
    id: projectId,
    project_id: projectId,
    status: 'pending',
    message: 'Generation started',
    format: fmt.format,
    aspect: fmt.aspect,
    target_seconds: fmt.target_seconds,
    remaining_credits: targetUser.credits,
    available_credits: availableCredits(targetUser),
  });
});

// Get Video Project
app.get('/api/video/:id', (req: Request, res: Response) => {
  const project = resolveLiveProject(req.params.id);
  if (!project) {
    return res.status(404).json({ error: 'Project not found' });
  }
  const me = sessionUser(req);
  if (me && project.user_id === me.user_id) return res.json(ownerView(presentProject(project, me)));
  // shared link: only what the watch page needs (allow-list), never prompts, scripts, uploads or server details
  res.json(publicVideoView(project));
});

const PUBLIC_VIDEO_FIELDS = [
  'id', 'title', 'status', 'progress', 'progress_message', 'video_url', 'poster_url', 'aspect', 'format', 'duration',
  'chapters', 'description', 'created_at', 'completed_at', 'updated_at', 'watermarked', 'language',
] as const;
function publicVideoView(p: Project) {
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_VIDEO_FIELDS) if ((p as any)[k] !== undefined) out[k] = (p as any)[k];
  if (p.status === 'failed') out.error_message = 'This video could not be created.';
  return scrubPaths(out, [UPLOADS_DIR, __dirname]);
}
/** The owner's view: everything they need, minus server paths and internal cost/billing details. */
function ownerView<T extends Record<string, any>>(p: T): T {
  const { cost_breakdown: _c, ...rest } = p as any;
  return scrubPaths(rest, [UPLOADS_DIR, __dirname]) as T;
}

/** Caption style from the client: known keys, bounded values (it is passed to the subtitle renderer). */
function sanitizeStyle(raw: unknown): Project['style'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (++n > 40) break;
    if (!/^[A-Za-z_][\w]{0,39}$/.test(k)) continue;
    if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.max(-10000, Math.min(10000, v));
    else if (typeof v === 'string' && v.length <= 60 && /^[\w #.,%()\-]*$/.test(v)) out[k] = v;
  }
  return out as Project['style'];
}

function ownProject(req: Request, res: Response): { user: User; project: Project } | undefined {
  const user = requireUser(req, res);
  if (!user) return undefined;
  const project = resolveLiveProject(req.params.id);
  if (!project || project.user_id !== user.user_id) { res.status(404).json({ error: 'Project not found' }); return undefined; }
  return { user, project };
}

// Modify Video Project — always creates a NEW version; the old one is retired only after success.
app.post('/api/video/:id/modify', async (req: Request, res: Response) => {
  const own = ownProject(req, res);
  if (!own) return;
  const original = own.project;
  if (!rateOk(`gen:${own.user.user_id}`, 20, 60 * 60_000)) {
    return res.status(429).json({ error: 'rate_limited', message: 'Too many edits in the last hour. Please wait a bit.' });
  }
  if (original.status === 'processing' || original.status === 'pending' || hasLiveSuccessor(original.id)) {
    return res.status(409).json({ error: 'busy', message: 'This video is still being processed.' });
  }
  if (activeJobsOf(own.user.user_id) >= MAX_JOBS_PER_USER) {
    return res.status(429).json({ error: 'busy', message: `You already have ${MAX_JOBS_PER_USER} videos rendering. Wait for one to finish.` });
  }

  const newPrompt = req.body.prompt || original.prompt;
  if (typeof newPrompt !== 'string' || newPrompt.length > 4000) return res.status(400).json({ error: 'Prompt is too long (max 4000 characters).' });
  const attachments = req.body.attachments || [];
  // Content policy before anything is reserved (the await below must not race a second edit)
  if (!(await promptAllowed(own.user, newPrompt, res, 'edit'))) return;
  if ((original.status as string) === 'processing' || (original.status as string) === 'pending' || hasLiveSuccessor(original.id)) {
    return res.status(409).json({ error: 'busy', message: 'This video is still being processed.' });
  }

  const lang = typeof req.body.language === 'string' && /^(auto|[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})?)$/.test(req.body.language) ? req.body.language : original.language;
  const isRussian = String(lang || 'en').toLowerCase().startsWith('ru');
  const targetUser = own.user;
  const available = availableCredits(targetUser);
  if (available < MIN_EDIT_CREDITS) {
    return res.status(402).json({
      error: 'Insufficient credits',
      message: isRussian
        ? `Недостаточно кредитов для правок: нужно минимум ${MIN_EDIT_CREDITS}, доступно ${available}.`
        : `Not enough credits to edit: at least ${MIN_EDIT_CREDITS} needed, you have ${available}.`,
      required: MIN_EDIT_CREDITS,
      current: available,
    });
  }

  let editBudget = budgetFor(available, original.format === 'long' ? Math.max(1.0, ((original.duration || original.target_seconds || 600) / 60) * 0.2) : 1.0);

  let editFiles: string[] = [];
  if (Array.isArray(attachments) && attachments.length > 0) {
    // only this user's own uploaded images (never work folders, other users' files or rendered masters)
    const urls = attachments.slice(0, 20).map((a: any) => (typeof a === 'string' ? a : a && (a.uploadedUrl || a.url))).filter((u: any) => typeof u === 'string' && !u.startsWith('blob:'));
    editFiles = urls.map((u: string) => ownedUploadPath(own.user.user_id, u))
      .filter((p: string | null): p is string => !!p && /\.(png|jpe?g|webp|heic)$/i.test(p));
  }

  const projectId = `proj_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const now = new Date().toISOString();
  const scenes = rewriteWorkPaths(cloneJson(original.scenes), original.id, projectId) as Project['scenes'];
  const words = rewriteWorkPaths(cloneJson(original.words), original.id, projectId) as Project['words'];
  const sourceState = rewriteWorkPaths(cloneJson(original.source_state), original.id, projectId) as Project['source_state'];
  const style = rewriteWorkPaths(cloneJson(original.style), original.id, projectId) as Project['style'];
  const chapters = rewriteWorkPaths(cloneJson(original.chapters), original.id, projectId) as Project['chapters'];
  const productImages = cloneJson(original.product_images);

  const level = (original.level === 'high' && !isCreator(targetUser)) ? 'default' : original.level;
  const newProject: Project = {
    id: projectId,
    user_id: targetUser.user_id,
    prompt: newPrompt,
    format_id: original.format_id,
    language: lang || original.language,
    status: 'pending',
    progress: 5,
    progress_message: isRussian ? 'Применяем правки к видео...' : 'Applying edits to video...',
    created_at: now,
    updated_at: now,
    source_video_url: original.source_video_url,
    logo_url: original.logo_url,
    product_images: productImages,
    subtitle_style: original.subtitle_style,
    modified_from: original.id,
    title: original.title,
    words,
    scenes,
    full_script: original.full_script,
    level,
    style,
    kind: original.kind,
    source_state: sourceState,
    voice: original.voice,
    format: original.format,
    aspect: original.aspect,
    target_seconds: original.target_seconds,
    format_reason: original.format_reason,
    duration: original.duration,
    chapters,
    description: original.description,
    credits_reserved: Math.min(available, original.format === 'long' ? 1000 : 100),
    cost_usd: 0,
    credits_charged: 0,
  };

  copyWorkDirSafe(UPLOADS_DIR, original.id, projectId);
  db.projects[projectId] = newProject;
  saveDb();

  const stub = testHooksEnabled() && req.body?.test_stub === 'copy' ? 'copy' : undefined;
  enqueueJob(() => processVideoGeneration(projectId, true, newPrompt, editBudget, editFiles, stub ? { stub } : undefined));

  if (stub) {
    // Hold the HTTP response so the client can paint the optimistic card first.
    await new Promise((r) => setTimeout(r, 1500));
  }

  res.json({
    ...ownerView(presentProject(newProject, targetUser)),
    remaining_credits: targetUser.credits,
    available_credits: availableCredits(targetUser),
  });
});

// Export Video Project
app.post('/api/video/:id/export', (req: Request, res: Response) => {
  const own = ownProject(req, res);
  if (!own) return;
  const project = own.project;
  res.json({
    download_url: project.video_url || '',
    project_id: project.id,
    status: 'ready',
  });
});

// Video Library
app.get('/api/videos', (req: Request, res: Response) => {
  const me = requireUser(req, res);
  if (!me) return;
  const list = liveUserProjects(me.user_id).map((p) => ownerView(presentProject(p, me)));
  res.json({ projects: list, retention_days: retentionDaysFor(me, getRetentionSettings(db)) });
});

app.get('/api/videos/user/:userId', (req: Request, res: Response) => {
  const me = requireUser(req, res);
  if (!me) return;
  if (req.params.userId !== me.user_id) return res.status(403).json({ error: 'forbidden' });
  const userId = me.user_id;
  const list = liveUserProjects(userId).map((p) => ownerView(presentProject(p, me)));
  res.json({ projects: list, retention_days: retentionDaysFor(me, getRetentionSettings(db)) });
});

app.patch('/api/videos/:id', (req: Request, res: Response) => {
  const own = ownProject(req, res);
  if (!own) return;
  const project = own.project;
  if (typeof req.body.prompt === 'string') project.prompt = req.body.prompt.slice(0, 4000);
  project.updated_at = new Date().toISOString();
  saveDb();
  res.json(ownerView(presentProject(project, own.user)));
});

app.delete('/api/videos/:id', (req: Request, res: Response) => {
  const own = ownProject(req, res);
  if (!own) return;
  if (own.project.status === 'processing' || own.project.status === 'pending') {
    return res.status(409).json({ error: 'busy', message: 'This video is still rendering.' });
  }
  removeProjectFiles(own.project);
  delete db.projects[own.project.id];
  saveDb();
  res.json({ success: true });
});

// File Uploads
/** Auth + per-user rate limit in front of multer, so anonymous clients can't fill the disk. */
function uploadGate(req: Request, res: Response, next: any) {
  const user = requireUser(req, res);
  if (!user) return;
  if (!rateOk(`upl:${user.user_id}`, 600, 60 * 60_000)) return res.status(429).json({ error: 'rate_limited', message: 'Too many uploads. Please wait a bit.' });
  const why = restriction(user);
  if (why) return res.status(403).json({ error: 'account_restricted', message: why });
  // Disk-fill protection: refuse when the disk is nearly full or this user's daily volume is used up.
  const declared = Number(req.headers['content-length'] || 0);
  if (freeBytes(UPLOADS_DIR) - declared < MIN_FREE_BYTES) {
    return res.status(507).json({ error: 'storage_full', message: 'Uploads are paused for a moment. Please try again later.' });
  }
  if (declared > uploadVolumeLeft(user.user_id)) {
    return res.status(429).json({ error: 'upload_quota', message: 'Daily upload limit reached. Please try again tomorrow.' });
  }
  (req as any).nindUser = user;
  next();
}

/** Check that a finished upload is real media of an allowed kind, then run moderation and the thumbnail. */
async function acceptUpload(user: User, file: string, originalName: string, res: Response, mime?: string): Promise<string | undefined | false> {
  try {
    return await mediaSem.run(async () => {
      const bad = await validateMediaFile(file, originalName);
      if (bad) {
        try { fs.unlinkSync(file); } catch (_) {}
        console.warn(`[upload] rejected (${bad})`);
        res.status(415).json({ error: 'invalid_media', reason: bad, message: 'This file is not a supported video, image or audio file (or it is too long / too large).' });
        return false;
      }
      if (!(await uploadAllowed(user, file, res))) return false;
      recordUploadOwner(file, user.user_id);
      saveDb();
      return (await makeUploadThumbnail(file, originalName, mime)) || undefined;
    });
  } catch (e: any) {
    try { fs.unlinkSync(file); } catch (_) {}
    if (!res.headersSent) res.status(503).json({ error: 'server_busy', message: 'The server is busy. Please try again in a minute.' });
    return false;
  }
}

app.post('/api/upload', uploadGate, upload.single('file'), async (req: Request, res: Response) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }
  const upUser: User = (req as any).nindUser;
  addUploadVolume(upUser.user_id, req.file.size);
  const thumb = await acceptUpload(upUser, req.file.path, req.file.originalname, res, req.file.mimetype);
  if (thumb === false) return;
  const fileUrl = `/api/uploads/${req.file.filename}`;
  res.json({
    url: fileUrl,
    file_url: fileUrl,
    filename: req.file.filename,
    size: req.file.size,
    ...(thumb ? { thumbnail_url: thumb } : {}),
  });
});

// Chunked Uploads
const MAX_OPEN_CHUNK_SESSIONS = 5;
function dropChunkSession(id: string) {
  const s = db.chunk_uploads[id] as any;
  if (!s) return;
  for (const c of Object.values(s.chunks || {})) { try { fs.unlinkSync(String(c)); } catch (_) {} }
  delete db.chunk_uploads[id];
}
app.post('/api/upload/init', (req: Request, res: Response) => {
  const user = requireUser(req, res);
  if (!user) return;
  const why = restriction(user);
  if (why) return res.status(403).json({ error: 'account_restricted', message: why });
  if (!rateOk(`uplinit:${user.user_id}`, 60, 60 * 60_000)) return res.status(429).json({ error: 'rate_limited', message: 'Too many uploads. Please wait a bit.' });
  const { filename, total_chunks } = req.body || {};
  // basename only + media extension only (prevents ../ path traversal when the chunks are assembled)
  const safeName = path.basename(String(filename || 'file.bin')).replace(/[^\w.\-]+/g, '_').slice(-80);
  if (!UPLOAD_EXT.test(safeName)) return res.status(415).json({ error: 'unsupported_file_type', message: 'Please upload a video, image or audio file.' });
  const chunks = Math.floor(Number(total_chunks) || 1);
  if (chunks < 1 || chunks > 200) return res.status(400).json({ error: 'invalid_chunks' });
  // at most a few open sessions per user; the oldest abandoned one is dropped (with its chunk files)
  const mine = Object.entries(db.chunk_uploads).filter(([, v]: any) => v.user_id === user.user_id)
    .sort((a: any, b: any) => (a[1].created || 0) - (b[1].created || 0));
  while (mine.length >= MAX_OPEN_CHUNK_SESSIONS) dropChunkSession(mine.shift()![0]);
  const uploadId = `upl_${crypto.randomBytes(8).toString('hex')}`;
  db.chunk_uploads[uploadId] = {
    total_chunks: chunks,
    chunks: {},
    filename: safeName,
    user_id: user.user_id,
    bytes: 0,
    created: Date.now(),
  } as any;
  saveDb();
  res.json({ upload_id: uploadId });
});

app.post('/api/upload/chunk', uploadGate, chunkUpload.single('chunk'), (req: Request, res: Response) => {
  const { upload_id, chunk_index } = req.body || {};
  const uploadSession = typeof upload_id === 'string' ? (db.chunk_uploads[upload_id] as any) : undefined;
  const idx = Number(chunk_index);
  if (!uploadSession || !req.file || uploadSession.user_id !== (req as any).nindUser.user_id || !Number.isInteger(idx) || idx < 0 || idx >= uploadSession.total_chunks) {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
    return res.status(400).json({ error: 'Invalid upload session or chunk' });
  }
  // a re-sent chunk replaces the old file (no orphans) and the session can't grow past the upload size limit
  const prev = uploadSession.chunks[idx];
  if (prev) {
    try { uploadSession.bytes -= fs.statSync(prev).size; } catch (_) {}
    try { fs.unlinkSync(prev); } catch (_) {}
  }
  uploadSession.bytes = (uploadSession.bytes || 0) + req.file.size;
  addUploadVolume((req as any).nindUser.user_id, req.file.size);
  if (uploadSession.bytes > MAX_UPLOAD_BYTES) {
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    dropChunkSession(upload_id);
    saveDb();
    return res.status(413).json({ error: 'file_too_large', message: 'The file is too large (max 500 MB).' });
  }
  uploadSession.chunks[idx] = req.file.path;
  res.json({ success: true, chunk_index: idx });
});

app.post('/api/upload/complete', async (req: Request, res: Response) => {
  const user = requireUser(req, res);
  if (!user) return;
  const uploadId = String((req.query.upload_id as string) || (req.body && req.body.upload_id) || '');
  const session = db.chunk_uploads[uploadId] as any;
  if (!session || session.user_id !== user.user_id) return res.status(404).json({ error: 'Upload session not found' });
  for (let i = 0; i < session.total_chunks; i++) {
    const c = session.chunks[i];
    if (!c || !fs.existsSync(c)) return res.status(400).json({ error: 'missing_chunks', message: 'The upload is incomplete. Please try again.' });
  }
  if (freeBytes(UPLOADS_DIR) - (session.bytes || 0) < MIN_FREE_BYTES) {
    return res.status(507).json({ error: 'storage_full', message: 'Uploads are paused for a moment. Please try again later.' });
  }
  // claim the session first so two parallel "complete" calls can't assemble the same chunks
  delete db.chunk_uploads[uploadId];
  const finalName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${path.basename(session.filename)}`;
  const finalPath = path.join(UPLOADS_DIR, finalName);
  try {
    const { pipeline } = await import('stream/promises');
    const ws = fs.createWriteStream(finalPath);
    for (let i = 0; i < session.total_chunks; i++) {
      await pipeline(fs.createReadStream(session.chunks[i]), ws, { end: false });
    }
    await new Promise<void>((resolve, reject) => { ws.on('error', reject); ws.end(() => resolve()); });
  } catch (err) {
    console.error('Failed to assemble chunked upload:', (err as any)?.message || err);
    try { fs.unlinkSync(finalPath); } catch (_) {}
    for (const c of Object.values(session.chunks || {})) { try { fs.unlinkSync(String(c)); } catch (_) {} }
    saveDb();
    return res.status(500).json({ error: 'Failed to assemble upload' });
  }
  for (const c of Object.values(session.chunks || {})) { try { fs.unlinkSync(String(c)); } catch (_) {} }
  saveDb();
  const thumb = await acceptUpload(user, finalPath, session.filename, res);
  if (thumb === false) return;
  const fileUrl = `/api/uploads/${finalName}`;
  res.json({
    url: fileUrl,
    file_url: fileUrl,
    filename: finalName,
    ...(thumb ? { thumbnail_url: thumb } : {}),
  });
});

// Legacy prototype endpoints (fake 3D mockup / montage / placeholder transcription) are disabled:
// they returned placeholder output instead of real results. Voice input uses the browser's speech recognition.
const notAvailable = (_req: Request, res: Response) => res.status(410).json({ error: 'not_available', message: 'This feature is not available.' });
app.post('/api/device-mockup/create', notAvailable);
app.get('/api/montage/styles', notAvailable);
app.post('/api/montage/create', notAvailable);
app.get('/api/montage/:id', notAvailable);
app.post('/api/voice/transcribe', notAvailable);

// ======================= SUBSCRIPTIONS (Whop) =======================
function publicUrl(req: Request) {
  const env = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
  if (env) return env;
  // no PUBLIC_URL (local dev): req.protocol honours "trust proxy"; raw X-Forwarded-* headers are never trusted
  return `${req.protocol || 'http'}://${req.get('host') || 'localhost'}`;
}

/** New subscription month: unused subscription credits of the previous month expire, purchased/welcome credits stay. */
function grantSubscriptionPeriod(user: User, plan: PlanDef) {
  const extra = Math.max(0, (user.credits || 0) - (user.sub_credits || 0));
  user.sub_credits = plan.credits;
  user.credits = extra + plan.credits;
  user.last_deposit = user.credits;
  user.plan_credits = plan.credits;
}

function activateSubscription(user: User, plan: PlanDef, membershipId?: string | null, opts?: { intro_period?: boolean }) {
  const intro = opts && 'intro_period' in opts ? !!opts.intro_period : !!user.intro_period;
  const after: RetentionUser = {
    plan: plan.tier === 'starter' ? 'starter' : 'pro',
    plan_key: plan.key,
    subscription_status: 'active',
    intro_period: intro,
  };
  applyRetentionPlanChange(user, after, getRetentionSettings(db));
  user.plan = after.plan;
  user.plan_key = plan.key;
  user.billing_cycle = plan.cycle;
  user.intro_period = intro;
  if (user.subscription_status !== 'active' && user.subscription_status !== 'trialing') user.subscribed_at = new Date().toISOString();
  user.subscription_status = 'active';
  user.cancel_at_period_end = false;
  user.ever_subscribed = true;
  if (membershipId) user.whop_membership_id = membershipId;
}

function downgradeToFree(user: User, reason: string) {
  applyRetentionPlanChange(user, { plan: 'free', subscription_status: reason, intro_period: false, plan_key: undefined }, getRetentionSettings(db));
  user.credits = Math.max(0, (user.credits || 0) - (user.sub_credits || 0));
  user.sub_credits = 0;
  user.plan = 'free';
  user.subscription_status = reason;
  user.plan_key = undefined;
  user.plan_credits = undefined;
  user.next_credit_at = undefined;
  user.cancel_at_period_end = false;
  user.intro_period = false;
}

function findWhopUser(d: any): User | undefined {
  const meta = pick.meta(d);
  const uid = meta.nind_user_id || meta.user_id;
  if (uid && db.users[uid]) return db.users[uid];
  const mem = pick.membership(d);
  if (mem) { const u = Object.values(db.users).find((x) => x.whop_membership_id === mem); if (u) return u; }
  const email = pick.email(d);
  if (email) {
    const matches = Object.values(db.users).filter((x) => (x.email || '').toLowerCase() === email);
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}

const DAY = 86400000;

/** Processes a verified Whop event. Returns a short status string (for logs/tests). */
function processWhopEvent(evt: any): string {
  const type = String(evt?.type || '');
  const d = evt?.data || {};
  if (type === 'payment.succeeded') {
    const payId = String(d.id || '');
    if (payId && db.whop_payments![payId]) return 'duplicate_payment';
    const topup = topUpByVariant(pick.variant(d));
    if (topup || pick.meta(d).nind_topup) {
      const pack = topup || TOPUPS.find((t) => String(t.credits) === String(pick.meta(d).nind_topup));
      if (!pack) return 'ignored_unknown_topup';
      if (!topup && !coversPrice(d, pack.price)) {
        db.whop_unmatched!.push({ at: new Date().toISOString(), type, payment: payId, reason: 'metadata_topup_amount', variant: pick.variant(d) });
        return 'ignored_unverified_amount';
      }
      const user = findWhopUser(d);
      if (!user) { db.whop_unmatched!.push({ at: new Date().toISOString(), type, payment: payId, variant: pack.variantId, email: pick.email(d) }); return 'unmatched_user'; }
      // Purchased credits are not subscription credits: they never expire with the month.
      user.credits = (user.credits || 0) + pack.credits;
      user.last_deposit = Math.max(user.last_deposit || 0, user.credits);
      if (payId) db.whop_payments![payId] = user.user_id;
      if (!db.whop_topups) db.whop_topups = {};
      const topKey = payId || `t_${Date.now()}`;
      db.whop_topups[topKey] = { user_id: user.user_id, credits: pack.credits, created_at: new Date().toISOString() };
      logPayment({ id: topKey, user_id: user.user_id, kind: 'topup', referred: hasAffiliate(d) || undefined, credits: pack.credits, amount_usd: paidAmount(d, pack.price), created_at: new Date().toISOString() });
      console.log(`[whop] top-up ${payId} -> ${user.user_id} +${pack.credits} credits`);
      return 'topup_granted';
    }
    const byVariant = planByVariant(pick.variant(d));
    const plan = byVariant || PLANS.find((p) => p.key === pick.meta(d).nind_plan);
    if (!plan) return 'ignored_unknown_plan';
    // a payment for some other Whop product carrying our metadata must not unlock a plan it didn't pay for
    if (!byVariant && !coversPrice(d, Math.min(plan.price, plan.tier === 'starter' ? STARTER_INTRO.price : plan.price))) {
      db.whop_unmatched!.push({ at: new Date().toISOString(), type, payment: payId, reason: 'metadata_plan_amount', variant: pick.variant(d) });
      return 'ignored_unverified_amount';
    }
    const user = findWhopUser(d);
    if (!user) { db.whop_unmatched!.push({ at: new Date().toISOString(), type, payment: payId, variant: plan.variantId, email: pick.email(d) }); return 'unmatched_user'; }
    // First paid payment on the hidden intro price ($12.99) uses up one intro slot (once per user).
    // Its later renewals ($20, same Whop price) are regular Starter payments.
    const promoUsed = isIntroVariant(pick.variant(d)) && !user.starter_promo_used;
    // The intro payment is the ONLY place a referral reward is consumed (one per paid intro). The key is the Whop membership
    // (or the first payment id), so renewals of the same membership and retried events never consume again.
    let referralFirst = false;
    if (promoUsed && availableRewards(user) > 0) {
      const key = pick.membership(d) || `pay:${payId}`;
      const r = consumeReward(user, key);
      referralFirst = r === 'consumed';
      console.log(`[whop] intro payment: referral reward ${r}`);
    }
    if (promoUsed) { user.starter_promo_used = true; db.starter_promo_count = (db.starter_promo_count || 0) + 1; }
    // the $12.99 month keeps the watermark; any later $20+ payment lifts it
    activateSubscription(user, plan, pick.membership(d), { intro_period: promoUsed });
    if (d.user_id || d.user?.id) user.whop_user_id = d.user_id || d.user?.id;
    grantSubscriptionPeriod(user, plan);
    const now = Date.now();
    user.next_credit_at = plan.cycle === 'annual' ? new Date(now + 30 * DAY).toISOString() : undefined;
    user.period_end = new Date(now + (plan.cycle === 'annual' ? 365 : 30) * DAY).toISOString();
    if (payId) db.whop_payments![payId] = user.user_id;
    liftWatermarks(user);
    logPayment({ id: payId || `s_${Date.now()}`, user_id: user.user_id, kind: 'subscription', referred: hasAffiliate(d) || undefined, plan_key: plan.key, credits: plan.credits, amount_usd: paidAmount(d, promoUsed ? STARTER_INTRO.price : plan.price), promo: promoUsed || undefined, referral: referralFirst || undefined, created_at: new Date().toISOString() });
    console.log(`[whop] ${payId} -> ${user.user_id} ${plan.key} (+${plan.credits} credits, reason ${d.billing_reason || '-'})`);
    return 'granted';
  }
  if (type.startsWith('membership.')) {
    // memberships of other Whop products (same company) never change nind subscriptions
    const variant = pick.variant(d);
    if (variant && !planByVariant(variant) && !topUpByVariant(variant)) return 'ignored_foreign_variant';
    const user = findWhopUser(d);
    if (!user) return 'unmatched_user';
    const mem = pick.membership(d);
    if (user.whop_membership_id && mem && user.whop_membership_id !== mem && type !== 'membership.activated') return 'other_membership';
    const status = String(d.status || '');
    if (type === 'membership.activated' || status === 'active' || status === 'trialing') {
      const plan = planByVariant(pick.variant(d));
      // credits come with payment.succeeded; an intro-price membership keeps the watermark (intro month)
      if (plan && user.plan_key !== plan.key && type === 'membership.activated') activateSubscription(user, plan, mem, { intro_period: isIntroVariant(variant) && !user.ever_subscribed });
      else if (mem) user.whop_membership_id = mem;
      // "active" lifts the watermark: only for an account that really has a nind plan
      if ((status === 'active' || type === 'membership.activated') && user.plan_key) user.subscription_status = 'active';
      user.cancel_at_period_end = !!d.cancel_at_period_end;
      if (d.renewal_period_end) user.period_end = new Date(typeof d.renewal_period_end === 'number' ? d.renewal_period_end * 1000 : d.renewal_period_end).toISOString();
      return 'active';
    }
    if (status === 'past_due') { user.subscription_status = 'past_due'; return 'past_due'; }
    if (type === 'membership.deactivated' || ['canceled', 'expired', 'completed', 'unresolved'].includes(status)) {
      downgradeToFree(user, status || 'canceled');
      return 'downgraded';
    }
    return 'noop';
  }
  return 'ignored';
}

function handleWhopWebhook(req: Request, res: Response) {
  const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
  const secret = process.env.WHOP_WEBHOOK_SECRET || '';
  if (!secret) return res.status(503).json({ error: 'webhook_not_configured' });
  if (!verifyWebhook(raw, req.headers as any, secret)) return res.status(401).json({ error: 'invalid_signature' });
  let evt: any;
  try { evt = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'invalid_json' }); }
  const eventId = String(req.headers['webhook-id'] || evt.id || '');
  if (eventId && db.whop_events![eventId]) return res.json({ ok: true, result: 'duplicate_event' });
  let result = 'error';
  try { result = processWhopEvent(evt); } catch (e: any) { console.error('[whop] webhook error', e?.message); return res.status(500).json({ error: 'processing_failed' }); }
  if (eventId) db.whop_events![eventId] = new Date().toISOString();
  saveDb();
  res.json({ ok: true, result });
}

// Annual plans pay once a year but credits are issued monthly.
function refillAnnualCredits() {
  const now = Date.now();
  let changed = false;
  for (const u of Object.values(db.users)) {
    if (u.billing_cycle !== 'annual' || u.subscription_status !== 'active' || !u.plan_key || !u.next_credit_at) continue;
    if (Date.parse(u.next_credit_at) > now) continue;
    if (u.period_end && Date.parse(u.period_end) <= now) continue; // the yearly renewal payment refills instead
    const plan = PLANS.find((p) => p.key === u.plan_key);
    if (!plan) continue;
    grantSubscriptionPeriod(u, plan);
    u.next_credit_at = new Date(Date.parse(u.next_credit_at) + 30 * DAY).toISOString();
    changed = true;
    console.log(`[whop] annual monthly refill ${u.user_id} +${plan.credits}`);
  }
  if (changed) saveDb();
}
setInterval(refillAnnualCredits, 60 * 60 * 1000).unref?.();
setTimeout(refillAnnualCredits, 15000).unref?.();

app.get('/api/subscription/plans', (_req: Request, res: Response) => {
  res.json({
    plans: PLANS.map(({ key, tier, name, credits, cycle, price }) => ({ key, tier, name, credits, cycle, price })),
    topups: TOPUPS.map(({ credits, price }) => ({ credits, price })),
    retention: publicRetention(getRetentionSettings(db)),
  });
});

// The signed-in user's invite code and discount state (the page builds https://<origin>/?ref=CODE from it).
app.get('/api/referral', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const user = requireUser(req, res);
  if (!user) return;
  if (!rateOk(`refget:${user.user_id}`, 120, 60 * 60_000)) return res.status(429).json({ error: 'rate_limited' });
  const before = user.ref_code;
  const out = publicReferral(db as unknown as RefDb, user);
  if (!before) saveDb();
  res.json({ ...out, unlocked: introUnlocked(user), price: STARTER_INTRO.price });
});

// Public, read-only: is the Starter intro price live? No counts or limits are exposed.
app.get('/api/subscription/offer', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const user = sessionUser(req);
  const introActive = introPublic() && starterPromoState().active;
  const eligible = starterPromoEligible(user);
  const unlocked = introUnlocked(user);
  res.json({
    introActive,
    starter_intro: { active: introActive || unlocked, eligible, show: introForUser(user), unlocked, price: STARTER_INTRO.price, regular: STARTER_INTRO.regular },
    // The banner exists while the admin toggle is on; "unlocked" is true when this user earned the intro price.
    referral: { enabled: !!introSettings().enabled, percent: REFERRAL_PERCENT, price: REFERRAL_PRICE, regular: STARTER_INTRO.regular, unlocked },
    retention: publicRetention(getRetentionSettings(db)),
  });
});

// Body: { user_id, tier: 'starter'|'creator', credits?: 3000|6000|9000, cycle: 'monthly'|'annually' }
app.post('/api/subscription/checkout', async (req: Request, res: Response) => {
  const user = requireUser(req, res);
  if (!user) return;
  if (!rateOk(`chk:${user.user_id}`, 30, 60 * 60_000)) return res.status(429).json({ error: 'rate_limited' });
  const plan = findPlan(String(req.body?.tier || req.body?.plan || ''), Number(req.body?.credits), String(req.body?.cycle || 'monthly'));
  if (!plan) return res.status(400).json({ error: 'unknown_plan' });
  const sessionId = `chk_${crypto.randomBytes(8).toString('hex')}`;
  try {
    // Decided at request time, server side: the $12.99 intro only for a first-time buyer with an unused referral reward
    // (or while the public offer is switched on). The reward is only checked here; the webhook consumes it once the payment succeeds.
    const intro = plan.key === STARTER_INTRO.planKey && req.body?.intro !== false && introForUser(user);
    const co = await createCheckout(plan, user.user_id, `${publicUrl(req)}/subscription/success?session_id=${sessionId}`, intro);
    db.whop_checkouts![sessionId] = { user_id: user.user_id, plan_key: plan.key, created_at: new Date().toISOString() };
    saveDb();
    res.json({ url: co.url, session_id: sessionId, mode: co.mode, plan: plan.key, intro_price: intro, variant_id: intro ? STARTER_INTRO.variantId : plan.variantId });
  } catch (e: any) {
    console.error('[whop] checkout error', e?.message);
    res.status(502).json({ error: 'checkout_failed', message: 'Could not open checkout. Please try again.' });
  }
});

app.get('/api/subscription/status/:sessionId', (req: Request, res: Response) => {
  const chk = db.whop_checkouts?.[req.params.sessionId];
  if (!chk) return res.status(404).json({ status: 'unknown' });
  const me = sessionUser(req);
  if (me && me.user_id !== chk.user_id) return res.status(404).json({ status: 'unknown' });
  const user = db.users[chk.user_id];
  const paid = !!user && user.subscription_status === 'active' && user.plan_key === chk.plan_key;
  const expired = !paid && Date.now() - Date.parse(chk.created_at) > 2 * DAY;
  res.json({ status: paid ? 'active' : expired ? 'expired' : 'pending', payment_status: paid ? 'paid' : 'unpaid', plan: chk.plan_key, ...(me ? { credits: user?.credits } : {}) });
});

// Credit top-up (subscribers only): one-time Whop checkout for a fixed pack; credits arrive with payment.succeeded.
app.post('/api/topup', async (req: Request, res: Response) => {
  const user = requireUser(req, res);
  if (!user) return;
  const pack = TOPUPS.find((t) => t.credits === Math.floor(Number(req.body?.credits)));
  if (!pack) return res.status(400).json({ error: 'invalid_amount', message: 'Choose one of the credit packs.' });
  const active = user.subscription_status === 'active' || (!!user.plan && user.plan !== 'free');
  if (!active) return res.status(403).json({ error: 'subscription_required', message: 'Top-ups are available with an active subscription.' });
  if (!rateOk(`topup:${user.user_id}`, 30, 60 * 60_000)) return res.status(429).json({ error: 'rate_limited' });
  try {
    const co = await createCheckoutFor(pack.variantId, { nind_user_id: user.user_id, nind_topup: String(pack.credits) }, `${publicUrl(req)}/`);
    res.json({ checkout_url: co.url, credits: pack.credits, price: pack.price, mode: co.mode });
  } catch (e: any) {
    console.error('[whop] top-up checkout error', e?.message);
    res.status(502).json({ error: 'checkout_failed', message: 'Could not open checkout. Please try again.' });
  }
});

// User Management & Settings
app.put('/api/users/:userId', (req: Request, res: Response) => {
  const user = requireUser(req, res);
  if (!user) return;
  if (req.params.userId !== user.user_id) return res.status(403).json({ error: 'forbidden' });
  // never let the client set its own balance / plan or the manual-edit flags
  // whitelist of profile fields the client may change (never balance, plan, email or ids)
  const body = req.body || {};
  const safe: Record<string, any> = {};
  // plain text only: control characters (incl. RTL overrides / zero-width tricks) removed, bounded lengths
  const clean = (v: string, max: number) => v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => (c === '\n' ? '\n' : '')).trim().slice(0, max);
  for (const k of ['username', 'name', 'bio', 'language', 'picture', 'avatar']) {
    if (typeof body[k] === 'string') safe[k] = k === 'picture' || k === 'avatar' ? body[k].trim().slice(0, 500) : clean(body[k], k === 'bio' ? 1000 : k === 'language' ? 16 : 80);
  }
  if (typeof body.bio === 'string') safe.bio = clean(body.bio, 1000);
  if (safe.name !== undefined) safe.name = String(safe.name).replace(/\n/g, ' ');
  if (safe.language !== undefined && !/^[a-zA-Z-]{2,16}$/.test(safe.language)) delete safe.language;
  if (safe.username !== undefined) {
    const un = String(safe.username).replace(/\n/g, '');
    // validated only when it changes (older accounts may carry e-mail-derived names)
    if (un === user.username) delete safe.username;
    else {
      if (!/^[\p{L}\p{N}_.-]{2,30}$/u.test(un)) return res.status(400).json({ error: 'invalid_username', message: 'Username: 2-30 letters, digits, "_", "." or "-".' });
      const lower = un.toLowerCase();
      if (Object.values(db.users).some((u) => u.user_id !== user.user_id && String(u.username || '').toLowerCase() === lower)) {
        return res.status(409).json({ error: 'username_taken', message: 'This username is already taken.' });
      }
      safe.username = un;
    }
  }
  for (const k of ['picture', 'avatar']) {
    // this user's own uploads, our static assets or Google profile photos only (no javascript:/data:/foreign hosts)
    const v = safe[k];
    if (!v) continue;
    const own = ownedUploadPath(user.user_id, v);
    if (own) safe[k] = uploadRef(own);
    else if (/^\/assets\/[\w./-]+$/.test(v) && !v.includes('..')) safe[k] = v;
    else if (/^https:\/\/[a-z0-9-]+\.googleusercontent\.com\/[^\s"'<>]*$/i.test(v)) safe[k] = v;
    else delete safe[k];
  }
  const nextName = typeof safe.name === 'string' ? safe.name.trim() : undefined;
  if (nextName) {
    safe.name = nextName;
    if (nextName !== user.name) user.name_manual = true;
  }
  const nextPic = typeof safe.picture === 'string' && safe.picture
    ? safe.picture
    : (typeof safe.avatar === 'string' && safe.avatar ? safe.avatar : undefined);
  if (nextPic) {
    safe.picture = nextPic;
    safe.avatar = nextPic;
    user.picture_manual = true;
  }
  Object.assign(user, safe);
  saveDb();
  res.json({ user: publicUser(user) });
});

// Current user profile incl. live credit balance (used by Account page)
app.get('/api/users/:userId', (req: Request, res: Response) => {
  const user = requireUser(req, res);
  if (!user) return;
  if (req.params.userId !== user.user_id) return res.status(403).json({ error: 'forbidden' });
  res.json({ user: publicUser(user, { available_credits: availableCredits(user) }) });
});

app.get('/api/users/check-username/:username', (req: Request, res: Response) => {
  const me = requireUser(req, res);
  if (!me) return;
  if (!rateOk(`uname:${me.user_id}`, 60, 60_000)) return res.status(429).json({ error: 'rate_limited' });
  const username = String(req.params.username || '').toLowerCase().slice(0, 60);
  const taken = Object.values(db.users).some(
    (u) => String(u.username || '').toLowerCase() === username && u.user_id !== me.user_id
  );
  res.json({ available: !taken });
});

app.get('/api/user/notifications', (_req: Request, res: Response) => {
  res.json({ notifications: db.notifications || [] });
});

app.get('/api/users/:userId/notifications', (_req: Request, res: Response) => {
  res.json({ notifications: db.notifications || [] });
});

app.get('/api/users/:userId/team', (_req: Request, res: Response) => {
  res.json({ team: [], members: [] });
});

// ======================= SUPPORT =======================
const SUPPORT_INBOX = 'support@nind.pro';
const SUPPORT_RATE_WINDOW_MS = 10 * 60 * 1000;
const SUPPORT_RATE_MAX = 5;
const supportHits: Record<string, number[]> = {};

function smtpReady() {
  return !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function supportRateOk(key: string) {
  const now = Date.now();
  const recent = (supportHits[key] || []).filter((t) => now - t < SUPPORT_RATE_WINDOW_MS);
  if (recent.length >= SUPPORT_RATE_MAX) {
    supportHits[key] = recent;
    return false;
  }
  recent.push(now);
  supportHits[key] = recent;
  return true;
}

function buildSupportMailto(email: string, subject: string, message: string) {
  const body = `From: ${email || '(not provided)'}\n\n${message || ''}`;
  return `mailto:${SUPPORT_INBOX}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

async function sendSupportMail(entry: SupportRequest): Promise<boolean> {
  if (!smtpReady()) return false;
  try {
    const nodemailer = (await import('nodemailer')).default;
    const port = Number(process.env.SMTP_PORT || 587);
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    const from = process.env.SUPPORT_FROM || process.env.SMTP_USER || SUPPORT_INBOX;
    await transporter.sendMail({
      from,
      to: SUPPORT_INBOX,
      replyTo: entry.email,
      subject: entry.subject,
      text: `From: ${entry.email}\nUser: ${entry.user_id || '-'}\nFAQ: ${entry.faq_id || '-'}\n\n${entry.message}`,
    });
    return true;
  } catch (e) {
    console.error('[support] email send failed', e);
    return false;
  }
}

// Body: { email, subject, message, user_id?, faq_id? }
app.post('/api/support', async (req: Request, res: Response) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const subject = String(req.body?.subject || 'Help & Support').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) || 'Help & Support';
  const message = String(req.body?.message || '').trim().slice(0, 5000);
  const userId = sessionUser(req)?.user_id;
  const faqId = String(req.body?.faq_id || '').trim().slice(0, 80) || undefined;
  if (!email || email.length > 200 || !/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(email)) {
    return res.status(400).json({ error: 'invalid_email', message: 'Please enter a valid email address.' });
  }
  if (!message) {
    return res.status(400).json({ error: 'invalid_message', message: 'Please write a short message.' });
  }
  if (!supportRateOk(email) || !supportRateOk(`ip:${clientIp(req)}`) || !rateOk('support:global', Number(process.env.SUPPORT_GLOBAL_PER_HOUR || 200), 3600_000)) {
    return res.status(429).json({ error: 'rate_limited', message: 'Please wait a few minutes before sending another message.' });
  }
  const entry: SupportRequest = {
    id: `sup_${crypto.randomBytes(6).toString('hex')}`,
    user_id: userId,
    email,
    subject,
    message,
    faq_id: faqId,
    created_at: new Date().toISOString(),
    emailed: false,
  };
  if (!db.support_requests) db.support_requests = [];
  db.support_requests.push(entry);
  if (db.support_requests.length > 5000) db.support_requests.splice(0, db.support_requests.length - 5000);
  saveDb();
  const emailed = await sendSupportMail(entry);
  if (emailed) {
    entry.emailed = true;
    saveDb();
  }
  res.json({
    ok: true,
    id: entry.id,
    emailed,
    mailto: emailed ? undefined : buildSupportMailto(email, subject, message),
  });
});

// Uploads / JSON parse errors -> clean JSON responses instead of HTML stack traces
app.use((err: any, req: Request, res: Response, next: any) => {
  if (!err) return next();
  if (res.headersSent) return next(err);
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'file_too_large', message: 'Files up to 500 MB are supported.' });
  if (String(err?.message) === 'unsupported_file_type') return res.status(415).json({ error: 'unsupported_file_type', message: 'Please upload a video, image or audio file.' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json' });
  console.error('[http] unhandled error on', req.method, req.path, err?.message || err);
  res.status(500).json({ error: 'server_error' });
});

process.on('unhandledRejection', (e) => console.error('[process] unhandled rejection:', e));
process.on('uncaughtException', (e) => console.error('[process] uncaught exception:', e));

function startupChecks() {
  const prod = process.env.NODE_ENV === 'production';
  if (devAuthCodes()) console.warn('⚠️  DEV auth codes are ON (code 123456 works for any e-mail). Never run like this on the public site.');
  if (prod && !smtpReady()) console.warn('⚠️  SMTP_* is not set: e-mail login codes cannot be delivered (only Google sign-in will work).');
  if (prod && !process.env.PUBLIC_URL) console.warn('⚠️  PUBLIC_URL is not set (Google OAuth / Whop redirects use the Host header).');
  if (prod && !process.env.WHOP_WEBHOOK_SECRET) console.warn('⚠️  WHOP_WEBHOOK_SECRET is not set: subscriptions will not be credited.');
  if (prod && !process.env.GOOGLE_CLIENT_ID) console.warn('⚠️  GOOGLE_CLIENT_ID is not set: Google sign-in disabled.');
}

// ======================= FRONTEND SERVING =======================
async function startServer() {
  startupChecks();
  // Unknown API routes answer JSON 404 (not the SPA page); errors never leak stack traces.
  app.all('/api/*', (_req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((err: any, _req: Request, res: Response, next: any) => {
    if (res.headersSent) return next(err);
    const msg = String(err?.message || '');
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'file_too_large', message: 'The file is too large (max 500 MB).' });
    if (msg === 'unsupported_file_type') return res.status(415).json({ error: 'unsupported_file_type', message: 'Please upload a video, image or audio file.' });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) return res.status(400).json({ error: 'invalid_json' });
    console.error('[http] unhandled error:', msg);
    res.status(500).json({ error: 'server_error', message: 'Something went wrong. Please try again.' });
  });
  const HOST = process.env.HOST || '0.0.0.0';
  /** Slow-client protection (slowloris): headers must arrive quickly; a whole request may take at most 15 min (big uploads). */
  const harden = (srv: import('http').Server) => {
    srv.headersTimeout = 20_000;
    srv.requestTimeout = 15 * 60_000;
    srv.keepAliveTimeout = 10_000;
    srv.maxHeadersCount = 100;
    return srv;
  };
  const distDir = path.resolve(__dirname, 'dist');
  const httpsDeploy = /^https:\/\//i.test(process.env.PUBLIC_URL || '');
  // The Vite dev server must never face the internet: on an https deployment the built app is served even if
  // NODE_ENV was forgotten.
  const serveBuilt = fs.existsSync(distDir) && (process.env.NODE_ENV === 'production' || httpsDeploy);
  if (!serveBuilt && httpsDeploy) console.error('⚠️  PUBLIC_URL is https but there is no dist/ build: running the DEV server on a public URL. Run `npm run build` and NODE_ENV=production.');
  if (serveBuilt) {
    if (process.env.NODE_ENV !== 'production') console.warn('⚠️  https PUBLIC_URL without NODE_ENV=production: serving the built app from dist/ anyway.');
    app.use(express.static(distDir, { index: false, dotfiles: 'deny', redirect: false }));
    app.get('*', (req, res) => {
      // a missing file (has an extension) is a real 404, not the app page
      if (path.extname(req.path)) return res.status(404).type('text/plain').send('Not found');
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
    const srv = app.listen(PORT, HOST, () => {
      console.log(`🚀 nind ai server running on port ${PORT}`);
    });
    harden(srv);
  } else {
    // In dev mode, attach Vite HMR to HTTP server on port 3000
    const http = await import('http');
    const httpServer = harden(http.createServer(app));
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        watch: {
          ignored: [
            '**/uploads/**',
            '**/data/**',
            '**/*.json',
            '**/dist/**',
            '**/.git/**',
            '**/public/assets/**',
          ],
        },
      },
      appType: 'spa',
    });
    app.use(devServerGuard());
    app.use(vite.middlewares);

    httpServer.listen(PORT, HOST, () => {
      console.log(`🚀 nind ai server running on port ${PORT}`);
    });
  }
}

/**
 * The Vite dev middleware serves ANY file under the project folder (db.json, server code, package files...).
 * Only what the dev app needs gets through: app source under /src, Vite internals, pre-bundled deps, files of
 * public/ and extension-less SPA routes.
 */
function devServerGuard() {
  const publicDir = path.resolve(__dirname, 'public');
  const deny = (res: Response) => res.status(404).type('text/plain').send('Not found');
  return (req: Request, res: Response, next: any) => {
    let p = '';
    try { p = decodeURIComponent(req.path); } catch { return deny(res); }
    if (p.includes('..') || p.includes('\\') || p.includes('\0') || /\/\./.test(p.replace(/^\/node_modules\/\.vite\//, '/node_modules/vite-deps/'))) return deny(res);
    if (p === '/' || p === '/index.html') return next();
    if (/^\/(data|uploads|tools|models|pyenv|scratch|admin|admin-dist|dist|fonts|shots|backups)(\/|$)/i.test(p)) return deny(res);
    if (p.startsWith('/src/') || p === '/@vite/client' || p.startsWith('/@vite/') || p === '/@react-refresh' || p.startsWith('/@id/')) return next();
    if (p.startsWith('/node_modules/.vite/') || p.startsWith('/node_modules/vite/')) return next();
    if (p.startsWith('/@fs/')) return /\/node_modules\//.test(p) && /\.(m?js|cjs|css|woff2?|ttf|svg|png)$/i.test(p) ? next() : deny(res);
    // files of public/ (favicon, manifest, boot.js, icons...)
    if (path.extname(p)) {
      const f = path.resolve(publicDir, '.' + p);
      if (f.startsWith(publicDir + path.sep) && fs.existsSync(f)) return next();
      return deny(res);
    }
    if (p.startsWith('/node_modules') || p.startsWith('/@')) return deny(res);
    return next(); // SPA route -> index.html
  };
}

startServer().catch((err) => {
  console.error('Fatal server error:', err);
});
