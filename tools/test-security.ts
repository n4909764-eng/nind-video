/**
 * Offline unit checks for security.ts (no network beyond localhost, no paid APIs):
 *   npx tsx tools/test-security.ts
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { execFileSync } from 'child_process';
import { isPublicIp, stockHostAllowed, safeDownload, looksLikePlaylist, scrubPaths, userSafeError, validateMediaFile, imageMagicOk, Semaphore } from '../security';
import { lockInputs } from '../videoPipeline';

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra = '') => { if (cond) { pass++; console.log('ok  ', name); } else { fail++; console.log('FAIL', name, extra); } };

// IP classification
for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.5.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '224.0.0.1', '64:ff9b::7f00:1'])
  check(`private/reserved ${ip}`, !isPublicIp(ip));
for (const ip of ['8.8.8.8', '1.1.1.1', '151.101.1.69', '2606:4700:4700::1111'])
  check(`public ${ip}`, isPublicIp(ip));
check('not an IP', !isPublicIp('localhost'));

// host allowlist
check('allow images.pexels.com', stockHostAllowed('images.pexels.com'));
check('allow upload.wikimedia.org', stockHostAllowed('upload.wikimedia.org'));
check('deny pexels.com.evil.io', !stockHostAllowed('pexels.com.evil.io'));
check('deny evilpexels.com', !stockHostAllowed('evilpexels.com'));
check('deny localhost', !stockHostAllowed('localhost'));
check('deny metadata host', !stockHostAllowed('metadata.google.internal'));

// playlist sniffing
check('sniff #EXTM3U', looksLikePlaylist(Buffer.from('#EXTM3U\n#EXT-X-VERSION:3')));
check('sniff BOM + ffconcat', looksLikePlaylist(Buffer.from('\uFEFFffconcat version 1.0')));
check('sniff DASH xml', looksLikePlaylist(Buffer.from('<?xml version="1.0"?><MPD')));
check('mp4 not a playlist', !looksLikePlaylist(Buffer.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])));

// scrubbing
const s = scrubPaths({ a: '/workspace/newproj/src/uploads/work_p/scene_1.mp4', b: ['ffmpeg failed: /tmp/x/y.mp4 not found'], c: '/api/uploads/v.mp4' }, ['/workspace/newproj/src/uploads']);
check('scrub root', s.a === '/work_p/scene_1.mp4', s.a);
check('scrub other abs path', s.b[0] === 'ffmpeg failed: y.mp4 not found', s.b[0]);
check('keep public url', s.c === '/api/uploads/v.mp4');
const e = userSafeError('OpenRouter 401: key sk-or-v1-abcdefghijklmnopqrstuvwxyz rejected\n at /home/x/server.ts:1', []);
check('error redacts keys and stacks', !e.includes('abcdefghij') && !e.includes('server.ts'), e);

// ffmpeg inputs are locked to file/pipe
const li = lockInputs(['-f', 'lavfi', '-i', 'color=black', '-i', '/tmp/a.mp4', '-filter_complex', 'x', 'out.mp4']);
check('lockInputs: whitelist before file input', li.join(' ').includes('-protocol_whitelist file,pipe -i /tmp/a.mp4'), li.join(' '));
check('lockInputs: lavfi input untouched', li.join(' ').includes('-f lavfi -i color=black'), li.join(' '));

// SSRF: even an "allowed" host resolving to loopback is refused (DNS check at connect time)
const srv = http.createServer((_q, r) => { r.writeHead(200); r.end(Buffer.alloc(10000, 1)); }).listen(0, '127.0.0.1');
await new Promise((r) => srv.once('listening', r));
const port = (srv.address() as any).port;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nin33-'));
check('ssrf: loopback IP literal refused', !(await safeDownload(`http://127.0.0.1:${port}/x`, path.join(tmp, 'a'), { maxBytes: 1e6, timeoutSec: 5, allowHost: () => true })));
check('ssrf: localhost name refused (resolves private)', !(await safeDownload(`http://localhost/x`, path.join(tmp, 'b'), { maxBytes: 1e6, timeoutSec: 5, allowHost: () => true })));
check('ssrf: non-default port refused', !(await safeDownload(`http://images.pexels.com:8080/x`, path.join(tmp, 'c'), { maxBytes: 1e6, timeoutSec: 5 })));
check('ssrf: file:// refused', !(await safeDownload(`file:///etc/passwd`, path.join(tmp, 'd'), { maxBytes: 1e6, timeoutSec: 5 })));
check('ssrf: host outside allowlist refused', !(await safeDownload(`https://example.com/`, path.join(tmp, 'e'), { maxBytes: 1e6, timeoutSec: 5 })));
check('ssrf: credentials in URL refused', !(await safeDownload(`https://u:p@images.pexels.com/x`, path.join(tmp, 'f'), { maxBytes: 1e6, timeoutSec: 5 })));
srv.close();

// media validation
const mp4 = path.join(tmp, 'ok.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=160x120:d=1', '-pix_fmt', 'yuv420p', mp4]);
check('valid mp4', (await validateMediaFile(mp4, 'clip.mp4')) === null);
const m3u = path.join(tmp, 'pl.mp4');
fs.writeFileSync(m3u, '#EXTM3U\n#EXTINF:1,\nhttp://169.254.169.254/latest/meta-data/\n');
check('playlist rejected', (await validateMediaFile(m3u, 'pl.mp4')) !== null);
const txt = path.join(tmp, 'notes.mp4');
fs.writeFileSync(txt, 'hello world, this is not a video at all '.repeat(10));
check('text rejected', (await validateMediaFile(txt, 'notes.mp4')) !== null);
const png = path.join(tmp, 'p.png');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=32x32:d=1', '-frames:v', '1', png]);
check('valid png', (await validateMediaFile(png, 'p.png')) === null);
check('png bytes as .jpg rejected', !imageMagicOk(fs.readFileSync(png).subarray(0, 64), 'x.jpg'));
const huge = path.join(tmp, 'huge.png');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=16000x4000:d=1', '-frames:v', '1', huge]);
check('decompression-bomb sized image rejected', (await validateMediaFile(huge, 'huge.png')) === 'resolution_too_large');
fs.rmSync(tmp, { recursive: true, force: true });

// semaphore
const sem = new Semaphore(2, 1);
let maxActive = 0, active = 0;
const job = () => sem.run(async () => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 50)); active--; });
const results = await Promise.allSettled([job(), job(), job(), job()]);
check('semaphore caps concurrency', maxActive === 2, String(maxActive));
check('semaphore sheds load beyond the queue', results.some((r) => r.status === 'rejected'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
