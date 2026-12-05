/**
 * Security helpers (NIN-33): SSRF-safe downloads, upload validation, CSRF origin checks, response scrubbing,
 * a small semaphore and disk-space guard. No secrets live here.
 */
import fs from 'fs';
import path from 'path';
import net from 'net';
import dns from 'dns';
import http from 'http';
import https from 'https';
import { spawn } from 'child_process';
import type { Request } from 'express';

// ------------------------------------------------------------------ IP classification
const blocked = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  // 198.18.0.0/15 (benchmarking) is deliberately not blocked: sandboxed/egress-proxied hosts resolve every public
  // name into it. Add it (or anything else) with SSRF_EXTRA_BLOCK_CIDRS on a normal server if wanted.
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32],
] as [string, number][]) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  // (IPv4-mapped ::ffff:0:0/96 is NOT listed: Node's BlockList would then match every IPv4 address; isPublicIp
  // unwraps mapped addresses and checks the IPv4 part instead.)
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as [string, number][]) blocked.addSubnet(a, p, 'ipv6');
for (const c of String(process.env.SSRF_EXTRA_BLOCK_CIDRS || '').split(',').map((x) => x.trim()).filter(Boolean)) {
  const [a, p] = c.split('/');
  const v = net.isIP(a);
  if (v && Number(p) >= 0) blocked.addSubnet(a, Number(p), v === 6 ? 'ipv6' : 'ipv4');
}

/** True for addresses that are routable on the public internet (not loopback/private/link-local/CGNAT/multicast...). */
export function isPublicIp(ip: string): boolean {
  const v = net.isIP(ip);
  if (!v) return false;
  if (v === 6) {
    const m = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (m) return isPublicIp(m[1]);
    return !blocked.check(ip, 'ipv6');
  }
  return !blocked.check(ip, 'ipv4');
}

// ------------------------------------------------------------------ SSRF-safe download
/** Hosts the stock-media downloader may fetch from (suffix match). STOCK_HOST_ALLOWLIST adds more (comma separated). */
const DEFAULT_STOCK_HOSTS = [
  'pexels.com', 'pixabay.com', 'vimeo.com', 'vimeocdn.com', 'wikimedia.org', 'wikipedia.org', 'openverse.org', 'staticflickr.com', 'flickr.com',
  'nappy.co', 'stocksnap.io', 'rawpixel.com', 'si.edu', 'nasa.gov', 'europeana.eu', 'metmuseum.org', 'clevelandart.org',
  'smk.dk', 'artic.edu', 'brooklynmuseum.org', 'geograph.org.uk', 'thingiverse.com', 'iconfinder.com', 'wordpress.com',
];
export function stockHostAllowed(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  const extra = String(process.env.STOCK_HOST_ALLOWLIST || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return [...DEFAULT_STOCK_HOSTS, ...extra].some((d) => h === d || h.endsWith('.' + d));
}

/** DNS lookup that refuses non-public answers, so a hostname can never be pointed at the box or the LAN. */
function publicLookup(hostname: string, options: any, cb: any) {
  dns.lookup(hostname, { all: true, family: 0 }, (err, addrs: any) => {
    if (err) return cb(err);
    const list = (Array.isArray(addrs) ? addrs : [addrs]) as { address: string; family: number }[];
    const bad = list.find((a) => !isPublicIp(a.address));
    if (!list.length || bad) return cb(Object.assign(new Error('blocked_address'), { code: 'EBLOCKED' }));
    if (options && options.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

/** First bytes that mean "this is a playlist/script, not media": never hand those to ffmpeg. */
export function looksLikePlaylist(head: Buffer): boolean {
  let h = head.subarray(0, 64);
  if (h[0] === 0xef && h[1] === 0xbb && h[2] === 0xbf) h = h.subarray(3); // UTF-8 BOM
  const s = h.toString('latin1').trimStart();
  return /^(#EXTM3U|#EXT-X|ffconcat|\[playlist\]|<\?xml|<MPD|<smil|<html|<!doctype|file\s*'|#!)/i.test(s);
}

export interface DownloadOpts { maxBytes: number; timeoutSec: number; allowHost?: (host: string) => boolean; userAgent?: string; maxRedirects?: number }

/**
 * Download a URL to a file: http(s) on ports 80/443 only, allowlisted hosts, public IPs only (checked at connect time,
 * so DNS rebinding does not help), every redirect re-checked, hard size and time caps. Resolves false on any problem.
 */
export function safeDownload(url: string, out: string, o: DownloadOpts): Promise<boolean> {
  const allow = o.allowHost || stockHostAllowed;
  const deadline = Date.now() + o.timeoutSec * 1000;
  const maxRedirects = o.maxRedirects ?? 5;
  const attempt = (u: string, hops: number): Promise<boolean> => new Promise((resolve) => {
    let parsed: URL;
    try { parsed = new URL(u); } catch { return resolve(false); }
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return resolve(false);
    const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    if (port !== 80 && port !== 443) return resolve(false);
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) ? !isPublicIp(host) : !allow(host)) return resolve(false);
    if (net.isIP(host) && !allow(host)) return resolve(false);
    const lib = parsed.protocol === 'https:' ? https : http;
    const left = deadline - Date.now();
    if (left <= 0) return resolve(false);
    const req = lib.get(parsed, { lookup: publicLookup as any, headers: { 'User-Agent': o.userAgent || 'nindVideoBot/1.0', Accept: '*/*' }, timeout: Math.min(left, 30_000) }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        if (hops >= maxRedirects) return resolve(false);
        let next = '';
        try { next = new URL(res.headers.location, parsed).toString(); } catch { return resolve(false); }
        return resolve(attempt(next, hops + 1));
      }
      if (code !== 200) { res.resume(); return resolve(false); }
      const len = Number(res.headers['content-length'] || 0);
      if (len && len > o.maxBytes) { res.destroy(); return resolve(false); }
      let size = 0;
      let first: Buffer | null = null;
      const tmp = `${out}.part`;
      const ws = fs.createWriteStream(tmp);
      const fail = () => { try { res.destroy(); } catch { /* */ } ws.destroy(); fs.rm(tmp, { force: true }, () => resolve(false)); };
      const timer = setTimeout(fail, Math.max(1, deadline - Date.now()));
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (!first) { first = c; if (looksLikePlaylist(c)) { clearTimeout(timer); return fail(); } }
        if (size > o.maxBytes) { clearTimeout(timer); fail(); }
      });
      res.on('error', () => { clearTimeout(timer); fail(); });
      res.pipe(ws);
      ws.on('finish', () => {
        clearTimeout(timer);
        if (size < 2048) return fs.rm(tmp, { force: true }, () => resolve(false));
        fs.rename(tmp, out, (e) => resolve(!e));
      });
      ws.on('error', () => { clearTimeout(timer); fail(); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(false));
  });
  return attempt(url, 0);
}

// ------------------------------------------------------------------ upload validation
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|heic|heif|avif|bmp)$/i;
const AUDIO_EXT = /\.(mp3|m4a|wav|aac|ogg|oga|opus|flac)$/i;
/** Demuxers we accept for uploads. Anything else (hls, concat, lavfi-like, subtitles, playlists, tty...) is refused. */
const OK_FORMATS = new Set([
  'mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2', 'matroska', 'webm', 'avi', 'mpegts', 'mpeg', 'mpegvideo', 'asf', 'flv', 'h264', 'hevc',
  'mp3', 'wav', 'aac', 'ogg', 'flac', 'opus', 'image2', 'png_pipe', 'jpeg_pipe', 'webp_pipe', 'gif', 'gif_pipe', 'bmp_pipe', 'heif',
  'avif', 'jpegxl_pipe', 'mpjpeg',
]);
export const MEDIA_LIMITS = {
  maxSeconds: Number(process.env.UPLOAD_MAX_SECONDS || 3 * 3600),
  maxPixels: Number(process.env.UPLOAD_MAX_PIXELS || 8192 * 4320),
  maxSide: 8192,
  maxImagePixels: Number(process.env.UPLOAD_MAX_IMAGE_PIXELS || 50_000_000),
};

function readHead(file: string, n = 64): Buffer {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(n); const r = fs.readSync(fd, b, 0, n, 0); return b.subarray(0, r); } finally { fs.closeSync(fd); }
}

/** Magic bytes for image types (the cheap first gate). */
export function imageMagicOk(head: Buffer, name: string): boolean {
  const e = path.extname(name).toLowerCase();
  const h = head;
  const ascii = (o: number, s: string) => h.subarray(o, o + s.length).toString('latin1') === s;
  if (e === '.png') return h.length > 8 && h.readUInt32BE(0) === 0x89504e47;
  if (e === '.jpg' || e === '.jpeg') return h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff;
  if (e === '.gif') return ascii(0, 'GIF87a') || ascii(0, 'GIF89a');
  if (e === '.webp') return ascii(0, 'RIFF') && ascii(8, 'WEBP');
  if (e === '.bmp') return ascii(0, 'BM');
  if (e === '.heic' || e === '.heif' || e === '.avif') return ascii(4, 'ftyp');
  return false;
}

function ffprobeJson(file: string, timeoutMs = 30_000): Promise<any | null> {
  return new Promise((resolve) => {
    const p = spawn('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', file]);
    let out = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => { out += d; if (out.length > 4_000_000) p.kill('SIGKILL'); });
    p.on('close', (code) => { clearTimeout(t); if (code !== 0) return resolve(null); try { resolve(JSON.parse(out)); } catch { resolve(null); } });
    p.on('error', () => { clearTimeout(t); resolve(null); });
  });
}

/**
 * Checks that an uploaded file really is the media type its name says: magic bytes / no playlists, an allowed demuxer,
 * sane duration and resolution (no decompression-bomb sized frames). Returns null when fine, else a reason code.
 */
export async function validateMediaFile(file: string, originalName: string): Promise<string | null> {
  let head: Buffer;
  try { head = readHead(file, 64); } catch { return 'unreadable'; }
  if (head.length < 12) return 'too_small';
  if (looksLikePlaylist(head)) return 'not_media';
  const isImage = IMAGE_EXT.test(originalName);
  if (isImage && !imageMagicOk(head, originalName)) return 'type_mismatch';
  const j = await ffprobeJson(file);
  if (!j || !j.format) return isImage && /\.(heic|heif|avif)$/i.test(originalName) ? null : 'not_media';
  const formats = String(j.format.format_name || '').split(',');
  if (!formats.some((f) => OK_FORMATS.has(f))) return 'format_not_allowed';
  const streams: any[] = Array.isArray(j.streams) ? j.streams : [];
  if (!streams.some((s) => s.codec_type === 'video' || s.codec_type === 'audio')) return 'no_media_streams';
  if (!isImage) {
    const dur = Number(j.format.duration || 0);
    if (dur > MEDIA_LIMITS.maxSeconds) return 'too_long';
    if (AUDIO_EXT.test(originalName) && !streams.some((s) => s.codec_type === 'audio')) return 'type_mismatch';
  }
  for (const s of streams) {
    if (s.codec_type !== 'video') continue;
    const w = Number(s.width || 0), h = Number(s.height || 0);
    if (w > MEDIA_LIMITS.maxSide * (isImage ? 2 : 1) || h > MEDIA_LIMITS.maxSide * (isImage ? 2 : 1)) return 'resolution_too_large';
    if (w * h > (isImage ? MEDIA_LIMITS.maxImagePixels : MEDIA_LIMITS.maxPixels)) return 'resolution_too_large';
  }
  return null;
}

// ------------------------------------------------------------------ disk / concurrency
export function freeBytes(dir: string): number {
  try { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return Number.MAX_SAFE_INTEGER; }
}
export const MIN_FREE_BYTES = Number(process.env.MIN_FREE_DISK_MB || 2048) * 1024 * 1024;

export class Semaphore {
  private active = 0;
  private waiters: (() => void)[] = [];
  constructor(private max: number, private maxQueue = 200) {}
  get busy() { return this.active >= this.max && this.waiters.length >= this.maxQueue; }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      if (this.waiters.length >= this.maxQueue) throw Object.assign(new Error('server_busy'), { code: 'EBUSY' });
      await new Promise<void>((r) => this.waiters.push(r));
    }
    this.active++;
    try { return await fn(); } finally { this.active--; const n = this.waiters.shift(); if (n) n(); }
  }
}

// ------------------------------------------------------------------ CSRF / origin
/** For cookie-authenticated, state-changing requests: the browser must say the request came from our own origin. */
export function sameOriginRequest(req: Request): boolean {
  const host = String(req.headers.host || '').toLowerCase();
  const pub = (() => { try { return new URL(process.env.PUBLIC_URL || '').host.toLowerCase(); } catch { return ''; } })();
  const okHost = (h: string) => !!h && (h === host || (!!pub && h === pub));
  const origin = String(req.headers.origin || '');
  if (origin && origin !== 'null') { try { return okHost(new URL(origin).host.toLowerCase()); } catch { return false; } }
  const site = String(req.headers['sec-fetch-site'] || '');
  if (site) return site === 'same-origin';
  const ref = String(req.headers.referer || '');
  if (ref) { try { return okHost(new URL(ref).host.toLowerCase()); } catch { return false; } }
  return false;
}

// ------------------------------------------------------------------ response scrubbing
/** Replace absolute server paths inside any nested value with their file name, so APIs never reveal the server layout. */
export function scrubPaths<T>(value: T, roots: string[]): T {
  const rs = roots.filter(Boolean).map((r) => r.replace(/\/+$/, ''));
  const fix = (s: string) => {
    let out = s;
    for (const r of rs) if (out.includes(r)) out = out.split(r).join('');
    return out.replace(/(^|[\s'"(=])\/(?:home|root|tmp|var|opt|usr|workspace|srv|etc)\/[^\s'")]+/g, (_m, pre, off, str) => {
      const seg = String(_m).slice(String(pre).length);
      return pre + path.basename(seg);
    });
  };
  const walk = (v: any, depth: number): any => {
    if (depth > 12) return v;
    if (typeof v === 'string') return fix(v);
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v && typeof v === 'object') { const o: any = {}; for (const [k, x] of Object.entries(v)) o[k] = walk(x, depth + 1); return o; }
    return v;
  };
  return walk(value, 0);
}

/** Error text that is safe to show a user: no server paths, no key-looking strings, one line, short. */
export function userSafeError(msg: unknown, roots: string[]): string {
  let s = String(msg ?? '').split('\n')[0];
  s = scrubPaths(s, roots);
  s = s.replace(/\b(sk|or|pk|rk|whsec|ws|apik|nsn)[-_][A-Za-z0-9_\-]{12,}/g, '[redacted]').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  if (s.length > 240) s = s.slice(0, 237) + '...';
  return s || 'Something went wrong.';
}
