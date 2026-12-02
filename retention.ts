/**
 * Video retention: how long a user's finished videos stay on disk,
 * and the daily (plus startup) cleanup that removes expired ones.
 *
 * Defaults (overridable via .env and the admin panel):
 *   free 7d, $12.99 intro 14d, Starter / Starter+ 30d, Creator 90d.
 * Counted from project.created_at. Follows the user's CURRENT plan.
 * A downgrade or expiry shortens the window but never wipes instantly:
 * a grace of at least 3 days starts at the plan change.
 *
 * Cleanup never touches data/db.json backups, never follows path
 * traversal, and never deletes a file still referenced by another live project.
 * Logs are counts only.
 */
import fs from 'fs';
import path from 'path';

export const DAY_MS = 86_400_000;
export const MIN_GRACE_DAYS = 3;

export type RetentionTier = 'free' | 'intro' | 'starter' | 'creator';

export interface RetentionSettings {
  free: number;
  intro: number;
  starter: number;
  creator: number;
  grace_days: number;
}

export interface RetentionUser {
  plan?: string;
  plan_key?: string;
  subscription_status?: string;
  intro_period?: boolean;
  retention_grace_until?: string;
}

export interface RetentionProject {
  id: string;
  user_id?: string;
  status?: string;
  deleted_at?: string;
  created_at?: string;
  video_url?: string;
  poster_url?: string;
  audio_url?: string;
  source_video_url?: string;
  logo_url?: string;
  clean_video?: string;
  product_images?: string[];
}

export interface RetentionDb {
  users?: Record<string, RetentionUser>;
  projects?: Record<string, RetentionProject>;
  chunk_uploads?: Record<string, { chunks?: Record<number, string>; filename?: string }>;
  retention_settings?: Partial<RetentionSettings> & { updated_at?: string };
  retention_live_at?: string; // first time cleanup/policy went live; existing videos get grace
}

const DEFAULTS: RetentionSettings = { free: 7, intro: 14, starter: 30, creator: 90, grace_days: 3 };

function envInt(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function defaultRetentionSettings(): RetentionSettings {
  return {
    free: envInt('RETENTION_DAYS_FREE', DEFAULTS.free, 1, 3650),
    intro: envInt('RETENTION_DAYS_INTRO', DEFAULTS.intro, 1, 3650),
    starter: envInt('RETENTION_DAYS_STARTER', DEFAULTS.starter, 1, 3650),
    creator: envInt('RETENTION_DAYS_CREATOR', DEFAULTS.creator, 1, 3650),
    grace_days: envInt('RETENTION_GRACE_DAYS', DEFAULTS.grace_days, MIN_GRACE_DAYS, 365),
  };
}

function clampDays(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function getRetentionSettings(db: RetentionDb): RetentionSettings {
  const base = defaultRetentionSettings();
  const over = db.retention_settings || {};
  return {
    free: clampDays(over.free, base.free, 1, 3650),
    intro: clampDays(over.intro, base.intro, 1, 3650),
    starter: clampDays(over.starter, base.starter, 1, 3650),
    creator: clampDays(over.creator, base.creator, 1, 3650),
    grace_days: clampDays(over.grace_days, base.grace_days, MIN_GRACE_DAYS, 365),
  };
}

export function setRetentionSettings(db: RetentionDb, patch: Partial<RetentionSettings>): RetentionSettings {
  const cur = getRetentionSettings(db);
  const next: RetentionSettings = {
    free: patch.free != null ? clampDays(patch.free, cur.free, 1, 3650) : cur.free,
    intro: patch.intro != null ? clampDays(patch.intro, cur.intro, 1, 3650) : cur.intro,
    starter: patch.starter != null ? clampDays(patch.starter, cur.starter, 1, 3650) : cur.starter,
    creator: patch.creator != null ? clampDays(patch.creator, cur.creator, 1, 3650) : cur.creator,
    grace_days: patch.grace_days != null ? clampDays(patch.grace_days, cur.grace_days, MIN_GRACE_DAYS, 365) : cur.grace_days,
  };
  db.retention_settings = { ...next, updated_at: new Date().toISOString() };
  return next;
}

export function publicRetention(settings: RetentionSettings) {
  return { free: settings.free, intro: settings.intro, starter: settings.starter, creator: settings.creator, grace_days: settings.grace_days };
}

export function isActiveSub(user?: RetentionUser | null): boolean {
  const s = user?.subscription_status;
  return s === 'active' || s === 'trialing';
}

export function retentionTier(user?: RetentionUser | null): RetentionTier {
  if (!user || !isActiveSub(user)) return 'free';
  if (user.intro_period) return 'intro';
  const key = String(user.plan_key || '');
  const plan = String(user.plan || '');
  if (key.startsWith('creator') || plan === 'pro' || plan === 'creator') return 'creator';
  if (key.startsWith('starter') || plan === 'starter') return 'starter';
  return 'free';
}

export function retentionDaysFor(user: RetentionUser | null | undefined, settings: RetentionSettings): number {
  const tier = retentionTier(user);
  return settings[tier];
}

export function parseTime(iso?: string): number {
  if (!iso) return NaN;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : NaN;
}

/** If the next plan is shorter, start/extend the grace window. An upgrade clears it. */
export function applyRetentionPlanChange(user: RetentionUser, after: RetentionUser, settings: RetentionSettings, now = Date.now()): void {
  const oldDays = retentionDaysFor(user, settings);
  const newDays = retentionDaysFor(after, settings);
  if (newDays < oldDays) {
    const until = now + settings.grace_days * DAY_MS;
    const prev = parseTime(user.retention_grace_until);
    if (!Number.isFinite(prev) || prev < until) user.retention_grace_until = new Date(until).toISOString();
  } else if (newDays > oldDays) {
    delete user.retention_grace_until;
  }
}

export function isLiveProject(p?: RetentionProject | null): boolean {
  return !!p && p.status !== 'deleted' && !p.deleted_at;
}

export function projectExpiresAt(p: RetentionProject, user: RetentionUser | undefined, settings: RetentionSettings, now = Date.now(), liveAt?: number): number {
  const created = parseTime(p.created_at);
  const start = Number.isFinite(created) ? created : now;
  let expires = start + retentionDaysFor(user, settings) * DAY_MS;
  const grace = parseTime(user?.retention_grace_until);
  if (Number.isFinite(grace) && grace > expires) expires = grace;
  // Rolling the feature out must not instantly wipe videos already past the new window.
  // Videos still inside their plan window keep the normal created+days expiry.
  if (Number.isFinite(liveAt as number) && expires <= (liveAt as number)) {
    const launchGrace = (liveAt as number) + settings.grace_days * DAY_MS;
    if (launchGrace > expires) expires = launchGrace;
  }
  return expires;
}

export function daysLeft(expiresAt: number, now = Date.now()): number {
  return Math.max(0, Math.floor((expiresAt - now) / DAY_MS));
}

export function annotateProject<T extends RetentionProject>(p: T, user: RetentionUser | undefined, settings: RetentionSettings, now = Date.now(), liveAt?: number) {
  const deletesAt = projectExpiresAt(p, user, settings, now, liveAt);
  return {
    ...p,
    deletes_at: new Date(deletesAt).toISOString(),
    retention_days: retentionDaysFor(user, settings),
    days_left: daysLeft(deletesAt, now),
  };
}

const UPLOAD_PREFIX = '/api/uploads/';

export function projectFileUrls(p: RetentionProject): string[] {
  const raw = [p.video_url, p.poster_url, p.audio_url, p.source_video_url, p.logo_url, ...(p.product_images || [])];
  return raw.filter((u): u is string => typeof u === 'string' && u.startsWith(UPLOAD_PREFIX));
}

/** Resolve a public /api/uploads/ name or a bare filename to a path inside uploadsDir, or null. */
export function safeUploadPath(uploadsDir: string, nameOrUrl: string): string | null {
  const root = path.resolve(uploadsDir);
  const raw = String(nameOrUrl || '');
  const trimmed = raw.startsWith(UPLOAD_PREFIX) ? raw.slice(UPLOAD_PREFIX.length) : raw;
  const base = path.basename(trimmed);
  if (!base || base !== trimmed.replace(/\\/g, '/').split('/').pop()) return null;
  if (base.includes('..') || /[\/\\]/.test(base) || base.startsWith('.')) return null;
  const resolved = path.resolve(root, base);
  if (resolved !== path.join(root, base) || !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

export function safeWorkDir(uploadsDir: string, projectId: string): string | null {
  const id = path.basename(String(projectId || ''));
  if (!id || !/^[\w.-]+$/.test(id) || id.includes('..')) return null;
  const root = path.resolve(uploadsDir);
  const resolved = path.resolve(root, `work_${id}`);
  if (!resolved.startsWith(root + path.sep) || path.basename(resolved) !== `work_${id}`) return null;
  return resolved;
}

/** Copy work_<fromId>/ to work_<toId>/ without following symlinks. Returns false if skipped. */
export function copyWorkDirSafe(uploadsDir: string, fromId: string, toId: string): boolean {
  const src = safeWorkDir(uploadsDir, fromId);
  const dest = safeWorkDir(uploadsDir, toId);
  if (!src || !dest || src === dest) return false;
  const root = path.resolve(uploadsDir);
  if (!fs.existsSync(src)) return false;
  try {
    const st = fs.lstatSync(src);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
  } catch { return false; }
  copyDirNoFollow(src, dest, root);
  return fs.existsSync(dest);
}

function copyDirNoFollow(src: string, dest: string, root: string) {
  const rs = path.resolve(src);
  const rd = path.resolve(dest);
  if (!rs.startsWith(root + path.sep) || !rd.startsWith(root + path.sep)) return;
  fs.mkdirSync(rd, { recursive: true });
  for (const name of fs.readdirSync(rs)) {
    if (!name || name === '.' || name === '..' || name.includes('..') || name.includes('/') || name.includes('\\')) continue;
    const s = path.join(rs, name);
    const d = path.join(rd, name);
    if (!path.resolve(s).startsWith(rs + path.sep) || !path.resolve(d).startsWith(rd + path.sep)) continue;
    let st: fs.Stats;
    try { st = fs.lstatSync(s); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) copyDirNoFollow(s, d, root);
    else if (st.isFile()) fs.copyFileSync(s, d);
  }
}

export function liveFileNames(db: RetentionDb, exceptId?: string): Set<string> {
  const names = new Set<string>();
  for (const p of Object.values(db.projects || {})) {
    if (!isLiveProject(p) || p.id === exceptId) continue;
    for (const u of projectFileUrls(p)) {
      const base = path.basename(u);
      if (base) names.add(base);
    }
    if (p.clean_video) names.add(path.basename(p.clean_video));
  }
  return names;
}

export interface CleanupCounts {
  expired_projects: number;
  files_removed: number;
  shared_skipped: number;
  busy_skipped: number;
  parts_removed: number;
  orphan_work_removed: number;
  stale_chunks: number;
}

const EMPTY_COUNTS = (): CleanupCounts => ({
  expired_projects: 0,
  files_removed: 0,
  shared_skipped: 0,
  busy_skipped: 0,
  parts_removed: 0,
  orphan_work_removed: 0,
  stale_chunks: 0,
});

function unlinkSafe(file: string, root: string, dryRun: boolean): boolean {
  const resolved = path.resolve(file);
  if (!resolved.startsWith(root + path.sep)) return false;
  if (!fs.existsSync(resolved)) return false;
  const st = fs.lstatSync(resolved);
  if (st.isDirectory() || st.isSymbolicLink()) return false;
  if (!dryRun) fs.unlinkSync(resolved);
  return true;
}

function rmWorkSafe(dir: string, root: string, dryRun: boolean): boolean {
  const resolved = path.resolve(dir);
  if (!resolved.startsWith(root + path.sep)) return false;
  if (!fs.existsSync(resolved)) return false;
  const st = fs.lstatSync(resolved);
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  if (!dryRun) fs.rmSync(resolved, { recursive: true, force: true });
  return true;
}

export function expireProject(
  p: RetentionProject,
  db: RetentionDb,
  uploadsDir: string,
  dryRun: boolean,
): { files: number; shared: number } {
  const root = path.resolve(uploadsDir);
  const keep = liveFileNames(db, p.id);
  let files = 0;
  let shared = 0;
  for (const u of projectFileUrls(p)) {
    const dest = safeUploadPath(uploadsDir, u);
    if (!dest) continue;
    const base = path.basename(dest);
    if (keep.has(base)) { shared += 1; continue; }
    if (unlinkSafe(dest, root, dryRun)) files += 1;
  }
  // Dedicated voiceover_<id>.mp3 and work_<id>/ (clean master lives here)
  const work = safeWorkDir(uploadsDir, p.id);
  if (work && rmWorkSafe(work, root, dryRun)) files += 1;
  const voice = safeUploadPath(uploadsDir, `voiceover_${path.basename(p.id)}.mp3`);
  if (voice && !keep.has(path.basename(voice)) && unlinkSafe(voice, root, dryRun)) files += 1;
  else if (voice && keep.has(path.basename(voice))) shared += 1;

  if (!dryRun) {
    const row = p as RetentionProject & Record<string, unknown>;
    row.deleted_at = new Date().toISOString();
    row.status = 'deleted';
    row.video_url = '';
    row.poster_url = '';
    row.audio_url = '';
    row.clean_video = undefined;
    row.source_video_url = undefined;
    row.logo_url = undefined;
    row.product_images = undefined;
    // Keep prompt/title/cost/credits for billing history; drop heavy scene payloads.
    row.scenes = undefined;
    row.words = undefined;
    row.source_state = undefined;
  }
  return { files, shared };
}

export function cleanupAbandonedParts(uploadsDir: string, olderThanMs: number, dryRun: boolean, now = Date.now()): number {
  const root = path.resolve(uploadsDir);
  let n = 0;
  if (!fs.existsSync(root)) return 0;
  for (const name of fs.readdirSync(root)) {
    if (!name.endsWith('.part')) continue;
    const dest = safeUploadPath(uploadsDir, name);
    if (!dest) continue;
    try {
      const st = fs.lstatSync(dest);
      if (st.isDirectory() || st.isSymbolicLink()) continue;
      const age = now - st.mtimeMs;
      if (age < olderThanMs) continue;
      if (unlinkSafe(dest, root, dryRun)) n += 1;
    } catch { /* skip */ }
  }
  return n;
}

export function cleanupOrphanWork(db: RetentionDb, uploadsDir: string, dryRun: boolean): number {
  const root = path.resolve(uploadsDir);
  let n = 0;
  if (!fs.existsSync(root)) return 0;
  const liveIds = new Set<string>();
  const busyIds = new Set<string>();
  for (const p of Object.values(db.projects || {})) {
    if (!p?.id) continue;
    if (p.status === 'processing' || p.status === 'pending') busyIds.add(path.basename(p.id));
    if (isLiveProject(p)) liveIds.add(path.basename(p.id));
  }
  for (const name of fs.readdirSync(root)) {
    if (!/^work_[\w.-]+$/.test(name)) continue;
    const id = name.slice('work_'.length);
    if (liveIds.has(id) || busyIds.has(id)) continue;
    const dir = safeWorkDir(uploadsDir, id);
    if (!dir) continue;
    if (rmWorkSafe(dir, root, dryRun)) n += 1;
  }
  return n;
}

export function cleanupStaleChunks(db: RetentionDb, uploadsDir: string, olderThanMs: number, dryRun: boolean, now = Date.now()): number {
  if (!db.chunk_uploads) return 0;
  let n = 0;
  for (const [id, rec] of Object.entries(db.chunk_uploads)) {
    const paths = Object.values(rec?.chunks || {});
    if (!paths.length) {
      if (!dryRun) delete db.chunk_uploads[id];
      n += 1;
      continue;
    }
    let stale = true;
    let anyExist = false;
    for (const pth of paths) {
      const dest = safeUploadPath(uploadsDir, pth);
      if (!dest || !fs.existsSync(dest)) continue;
      anyExist = true;
      try {
        if (now - fs.statSync(dest).mtimeMs < olderThanMs) stale = false;
      } catch { /* skip */ }
    }
    if (!anyExist || stale) {
      n += 1;
      if (!dryRun) delete db.chunk_uploads[id];
    }
  }
  return n;
}

export function runRetentionCleanup(opts: {
  db: RetentionDb;
  uploadsDir: string;
  dryRun: boolean;
  now?: number;
}): CleanupCounts {
  const now = opts.now ?? Date.now();
  const settings = getRetentionSettings(opts.db);
  if (!opts.db.retention_live_at) opts.db.retention_live_at = new Date(now).toISOString();
  const liveAt = parseTime(opts.db.retention_live_at);
  const counts = EMPTY_COUNTS();
  const projects = opts.db.projects || {};
  const users = opts.db.users || {};

  for (const p of Object.values(projects)) {
    if (!isLiveProject(p)) continue;
    if (p.status === 'processing' || p.status === 'pending') { counts.busy_skipped += 1; continue; }
    const user = p.user_id ? users[p.user_id] : undefined;
    const expires = projectExpiresAt(p, user, settings, now, liveAt);
    if (expires > now) continue;
    const r = expireProject(p, opts.db, opts.uploadsDir, opts.dryRun);
    counts.expired_projects += 1;
    counts.files_removed += r.files;
    counts.shared_skipped += r.shared;
  }

  counts.parts_removed = cleanupAbandonedParts(opts.uploadsDir, DAY_MS, opts.dryRun, now);
  counts.orphan_work_removed = cleanupOrphanWork(opts.db, opts.uploadsDir, opts.dryRun);
  counts.stale_chunks = cleanupStaleChunks(opts.db, opts.uploadsDir, DAY_MS, opts.dryRun, now);
  return counts;
}

export function logCleanupCounts(phase: string, counts: CleanupCounts, dryRun: boolean): void {
  const tag = dryRun ? 'dry-run' : 'done';
  console.log(`[retention] ${phase} ${tag}: expired=${counts.expired_projects} files=${counts.files_removed} shared_kept=${counts.shared_skipped} busy=${counts.busy_skipped} parts=${counts.parts_removed} orphan_work=${counts.orphan_work_removed} stale_chunks=${counts.stale_chunks}`);
}
