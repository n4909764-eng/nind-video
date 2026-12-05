// NIN-33 security e2e against an ISOLATED server (fresh data, no API keys, test webhook secret). $0, no real payments.
// Fixtures: ffmpeg -f lavfi -i testsrc=s=320x240:d=2 -f lavfi -i sine=d=2 -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest ok.mp4;
//   ffmpeg -f lavfi -i testsrc=s=64x64:d=1 -frames:v 1 ok.png; cp ok.png fake.jpg; an #EXTM3U text as evil.mp4; an ffconcat text as evil2.mov.
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
const BASE = process.env.BASE || 'http://localhost:3199';
const ORIGIN = new URL(BASE).origin;
// Start an ISOLATED server (fresh data/, no API keys) with DEV_AUTH_CODES=1 and WHOP_WEBHOOK_SECRET=$TEST_WEBHOOK_SECRET,
// put ok.mp4 / ok.png / evil.mp4 / evil2.mov / fake.jpg fixtures in the working directory (see header), then:
//   BASE=http://localhost:3199 TEST_WEBHOOK_SECRET=... node tools/test-security-e2e.mjs
const SECRET = process.env.TEST_WEBHOOK_SECRET || '';
if (!SECRET) { console.error('set TEST_WEBHOOK_SECRET (the isolated server webhook secret)'); process.exit(2); }
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('ok  ', name); } else { fail++; console.log('FAIL', name, String(extra).slice(0, 300)); } };
const ip = () => `198.51.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`;
const run = Date.now().toString(36);

async function req(path, { method = 'GET', body, cookie, token, origin = ORIGIN, headers = {}, form } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (cookie) h.cookie = cookie;
  if (token) h.authorization = `Bearer ${token}`;
  if (origin && method !== 'GET') h.origin = origin;
  const r = await fetch(BASE + path, { method, headers: h, body: form || (body !== undefined ? JSON.stringify(body) : undefined), redirect: 'manual' });
  const text = await r.text();
  let data = {}; try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text, headers: r.headers };
}
const sidFrom = (r) => { const sc = r.headers.getSetCookie?.() || []; const c = sc.find((x) => x.startsWith('nind_sid=')); return c ? { raw: c, cookie: c.split(';')[0] } : null; };
async function signup(email, { wantToken = false } = {}) {
  const xff = ip();
  await req('/api/auth/send-code', { method: 'POST', body: { email }, headers: { 'x-forwarded-for': xff } });
  const r = await req('/api/auth/verify-code', { method: 'POST', body: { email, code: '123456', mode: 'signup' }, headers: { 'x-forwarded-for': xff, ...(wantToken ? { 'x-nind-token': '1' } : {}) } });
  const sid = sidFrom(r);
  return { r, user: r.data.user, cookie: sid?.cookie, rawCookie: sid?.raw, token: r.data.token };
}
const hook = async (type, data) => {
  const id = crypto.randomUUID();
  const body = JSON.stringify({ type, data });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', Buffer.from(SECRET.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
  const r = await fetch(BASE + '/api/webhooks/whop', { method: 'POST', headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` }, body });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
async function uploadFile(cookie, file, name, mime) {
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(file)], { type: mime }), name);
  return req('/api/upload', { method: 'POST', cookie, form: fd });
}
function rawGet(path) {
  return new Promise((resolve) => {
    const u = new URL(BASE);
    const s = net.connect(Number(u.port), u.hostname, () => s.write(`GET ${path} HTTP/1.1\r\nHost: ${u.host}\r\nAccept: */*\r\nConnection: close\r\n\r\n`));
    let buf = ''; s.on('data', (d) => (buf += d)); s.on('end', () => resolve(Number((buf.match(/^HTTP\/1\.1 (\d+)/) || [])[1] || 0))); s.on('error', () => resolve(0));
  });
}

// ---------------------------------------------------------------- 1. dev server does not leak project files
for (const p of ['/data/db.json', '/server.ts', '/admin.ts', '/package.json', '/node_modules/.package-lock.json', '/tools/media_helper.py', '/.env', '/data/backups/', '/README.md', '/vite.config.ts', '/uploads/', '/security.ts']) {
  const r = await fetch(BASE + p, { headers: { accept: '*/*' } });
  const t = await r.text();
  check(`dev leak blocked ${p}`, r.status === 404 || r.status === 403 || (r.status === 200 && t.includes('<div id="root">')), `${r.status} ${t.slice(0, 80)}`);
}
for (const p of ['/src/../data/db.json', '/src/%2e%2e/data/db.json', `/@fs${process.cwd().replace(/\/scratch.*$/, '')}/scratch/t135srv/app/data/db.json`, '/@fs/etc/passwd']) {
  const st = await rawGet(p);
  check(`raw traversal blocked ${p}`, st === 404 || st === 403 || st === 400, st);
}
{
  const r1 = await fetch(BASE + '/', { headers: { accept: 'text/html' } });
  const r2 = await fetch(BASE + '/src/main.tsx');
  const r3 = await fetch(BASE + '/boot.js');
  check('app still served (/, /src/main.tsx, /boot.js)', r1.status === 200 && r2.status === 200 && r3.status === 200, `${r1.status} ${r2.status} ${r3.status}`);
}

// ---------------------------------------------------------------- 2. cookie sessions + CSRF
const A = await signup(`nin33-a-${run}@example.invalid`);
check('verify-code sets HttpOnly SameSite cookie', !!A.cookie && /HttpOnly/i.test(A.rawCookie) && /SameSite=Lax/i.test(A.rawCookie), A.rawCookie);
check('verify-code JSON has no token by default', !A.r.data.token && !A.user?.token, JSON.stringify(A.r.data).slice(0, 200));
check('publicUser hides internal fields', A.user && !('ip_hashes' in A.user) && !('device_hashes' in A.user) && !('mod_violations' in A.user), Object.keys(A.user || {}).join(','));
let me = await req('/api/auth/me', { cookie: A.cookie });
check('cookie authenticates GET', me.status === 200 && me.data.user?.user_id === A.user.user_id, me.status);
const uid = A.user.user_id;
let put = await req(`/api/users/${uid}`, { method: 'PUT', cookie: A.cookie, body: { bio: 'x' }, origin: '' });
check('cookie PUT without Origin rejected (CSRF)', put.status === 401, put.status);
put = await req(`/api/users/${uid}`, { method: 'PUT', cookie: A.cookie, body: { bio: 'x' }, origin: 'https://evil.example' });
check('cookie PUT from foreign Origin rejected (CSRF)', put.status === 401, put.status);
put = await req(`/api/users/${uid}`, { method: 'PUT', cookie: A.cookie, body: { bio: 'hello\u202e' } });
check('cookie PUT same-origin works, control chars stripped', put.status === 200 && put.data.user?.bio === 'hello', JSON.stringify(put.data).slice(0, 120));
put = await req(`/api/users/${uid}`, { method: 'PUT', cookie: A.cookie, body: { picture: 'https://evil.example/api/uploads/x.png', username: '<script>' } });
check('bad username rejected', put.status === 400 && put.data.error === 'invalid_username', JSON.stringify(put.data));
put = await req(`/api/users/${uid}`, { method: 'PUT', cookie: A.cookie, body: { picture: 'https://evil.example/api/uploads/x.png' } });
check('foreign-host picture ignored', put.status === 200 && !String(put.data.user?.picture || '').includes('evil'), JSON.stringify(put.data.user?.picture));
const T = await signup(`nin33-t-${run}@example.invalid`, { wantToken: true });
check('X-Nind-Token: 1 returns token for API clients', /^nsn_[a-f0-9]{64}$/.test(T.token || ''), JSON.stringify(T.r.data).slice(0, 100));
const mig = await req('/api/auth/migrate', { method: 'POST', token: T.token });
check('migrate moves Bearer token into cookie', mig.status === 200 && !!sidFrom(mig), mig.status);
const migBad = await req('/api/auth/migrate', { method: 'POST', token: T.token, origin: 'https://evil.example' });
check('migrate refuses foreign origin', migBad.status === 403, migBad.status);
check('bogus bearer is ignored', (await req('/api/auth/me', { token: 'nsn_' + '0'.repeat(64) })).status === 401);
const out = await req('/api/auth/logout', { method: 'POST', cookie: T.cookie });
const sc = out.headers.getSetCookie?.() || [];
check('logout clears cookie', sc.some((c) => c.startsWith('nind_sid=;') || /nind_sid=;|Expires=Thu, 01 Jan 1970/.test(c)), sc.join(' | '));
check('session revoked after logout', (await req('/api/auth/me', { cookie: T.cookie })).status === 401);
check('check-username needs a session', (await req('/api/users/check-username/abc')).status === 401);

// ---------------------------------------------------------------- 3. uploads: real media only
let up = await uploadFile(A.cookie, 'ok.mp4', 'clip.mp4', 'video/mp4');
check('valid mp4 upload accepted', up.status === 200 && /^\/api\/uploads\//.test(up.data.url || ''), JSON.stringify(up.data));
const aVideo = up.data.url;
up = await uploadFile(A.cookie, 'ok.png', 'pic.png', 'image/png');
check('valid png upload accepted', up.status === 200, JSON.stringify(up.data));
const aImage = up.data.url;
up = await uploadFile(A.cookie, 'evil.mp4', 'playlist.mp4', 'video/mp4');
check('HLS playlist disguised as .mp4 rejected', up.status === 415, JSON.stringify(up.data));
up = await uploadFile(A.cookie, 'evil2.mov', 'concat.mov', 'video/quicktime');
check('ffconcat list disguised as .mov rejected', up.status === 415, JSON.stringify(up.data));
up = await uploadFile(A.cookie, 'fake.jpg', 'photo.jpg', 'image/jpeg');
check('PNG bytes named .jpg rejected (magic mismatch)', up.status === 415, JSON.stringify(up.data));
up = await uploadFile(A.cookie, 'ok.png', 'page.html', 'text/html');
check('.html upload rejected', up.status === 415, JSON.stringify(up.data));
check('anonymous upload rejected', (await uploadFile(undefined, 'ok.png', 'p.png', 'image/png')).status === 401);
// chunked
let init = await req('/api/upload/init', { method: 'POST', cookie: A.cookie, body: { filename: 'big.mp4', total_chunks: 2 } });
const upl = init.data.upload_id;
const buf = fs.readFileSync('ok.mp4');
const half = Math.ceil(buf.length / 2);
const sendChunk = async (i, data) => { const fd = new FormData(); fd.append('upload_id', upl); fd.append('chunk_index', String(i)); fd.append('chunk', new Blob([data]), 'blob'); return req('/api/upload/chunk', { method: 'POST', cookie: A.cookie, form: fd }); };
await sendChunk(0, Buffer.alloc(1000, 1)); // replaced below (must not leave an orphan)
await sendChunk(0, buf.subarray(0, half));
await sendChunk(1, buf.subarray(half));
let comp = await req('/api/upload/complete', { method: 'POST', cookie: A.cookie, body: { upload_id: upl } });
check('chunked upload assembles a valid file', comp.status === 200 && /^\/api\/uploads\//.test(comp.data.url || ''), JSON.stringify(comp.data));
comp = await req('/api/upload/complete', { method: 'POST', cookie: A.cookie, body: { upload_id: upl } });
check('chunk session cannot be completed twice', comp.status === 404, comp.status);
init = await req('/api/upload/init', { method: 'POST', cookie: A.cookie, body: { filename: 'x.mp4', total_chunks: 1 } });
{ const fd = new FormData(); fd.append('upload_id', init.data.upload_id); fd.append('chunk_index', '0'); fd.append('chunk', new Blob([Buffer.alloc(9 * 1024 * 1024)]), 'blob');
  const r = await req('/api/upload/chunk', { method: 'POST', cookie: A.cookie, form: fd });
  check('chunk over 8 MB rejected', r.status === 413, r.status); }
check('uploads never serve work_ dirs or .part', (await fetch(BASE + '/api/uploads/work_x/clean_video_x.mp4')).status === 404);
{ const r = await fetch(BASE + aImage); check('upload served with sandbox CSP', r.status === 200 && /sandbox/.test(r.headers.get('content-security-policy') || ''), r.headers.get('content-security-policy')); }

// ---------------------------------------------------------------- 4. IDOR: other users' files / projects
const B = await signup(`nin33-b-${run}@example.invalid`);
// give both users credits through a signed (test-secret) plan payment
for (const [U, n] of [[A, 1], [B, 2]]) {
  const r = await hook('payment.succeeded', { id: `pay_nin33_${n}_${run}`, variant_id: 'plan_TZOKWqftoUoDz', membership_id: `mem_nin33_${n}_${run}`, final_amount: 69, metadata: { nind_user_id: U.user.user_id } });
  check(`signed creator payment granted (${n})`, r.data.result === 'granted', JSON.stringify(r.data));
}
for (const [label, ref] of [['A upload', aVideo], ['work_ clean master', '/api/uploads/work_proj_1/clean_video_proj_1.mp4'], ['traversal', '/api/uploads/../data/db.json'], ['absolute', '/etc/passwd'], ['full URL to A file', `http://evil.example${aVideo}`]]) {
  const r = await req('/api/video/generate', { method: 'POST', cookie: B.cookie, body: { prompt: 'Edit my clip', source_video_url: ref } });
  check(`B cannot use ${label} as source`, r.status === 400 && r.data.error === 'file_not_found', `${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
}
{ const r = await req('/api/video/generate', { method: 'POST', cookie: B.cookie, body: { prompt: 'Ad for my product', product_images: [aImage] } });
  check('B cannot use A image as product image', r.status === 400 && r.data.error === 'file_not_found', `${r.status}`); }
{ const r = await req('/api/video/generate', { method: 'POST', cookie: B.cookie, body: { prompt: 'x', language: '../../etc' } });
  check('odd language value rejected', r.status === 400, r.status); }
// A creates a project from her own upload (no API keys on this server: the job fails at $0)
const gen = await req('/api/video/generate', { method: 'POST', cookie: A.cookie, body: { prompt: 'A short clip about cats', source_video_url: aVideo, style: { subtitle_font: 'inter', evil: { nested: 1 }, highlight_color: '#FF0000', x: '<img src=x onerror=alert(1)>' } } });
check('A can use her own upload', gen.status === 200 && !!gen.data.id, `${gen.status} ${JSON.stringify(gen.data).slice(0, 200)}`);
const pid = gen.data.id;
if (pid) {
  await new Promise((r) => setTimeout(r, 4000));
  const pub = await req(`/api/video/${pid}`);
  const allowed = new Set(['id', 'title', 'status', 'progress', 'progress_message', 'video_url', 'poster_url', 'aspect', 'format', 'duration', 'chapters', 'description', 'created_at', 'completed_at', 'updated_at', 'watermarked', 'language', 'error_message']);
  const extra = Object.keys(pub.data).filter((k) => !allowed.has(k));
  check('public share view is allow-listed (no prompt/source/script)', pub.status === 200 && extra.length === 0 && !('prompt' in pub.data), extra.join(','));
  const own = await req(`/api/video/${pid}`, { cookie: A.cookie });
  check('owner view has no absolute server paths', own.status === 200 && !/\/workspace\/|\/home\/|\/tmp\//.test(own.text), own.text.slice(0, 200));
  check('owner view: style sanitized', !own.data.style || (!('evil' in own.data.style) && !('x' in own.data.style)), JSON.stringify(own.data.style));
  const ex = await req(`/api/video/${pid}/export`, { method: 'POST', cookie: B.cookie });
  check('export of A project by B -> 404', ex.status === 404, ex.status);
  const ex2 = await req(`/api/video/${pid}/export`, { method: 'POST' });
  check('anonymous export -> 401', ex2.status === 401, ex2.status);
  const mod = await req(`/api/video/${pid}/modify`, { method: 'POST', cookie: B.cookie, body: { prompt: 'x' } });
  check('B cannot modify A project', mod.status === 404, mod.status);
}

// ---------------------------------------------------------------- 5. Whop hardening
const C = await signup(`nin33-c-${run}@example.invalid`);
let r = await hook('payment.succeeded', { id: `pay_meta_${run}`, variant_id: 'plan_someOtherProduct', final_amount: 1, metadata: { nind_user_id: C.user.user_id, nind_plan: 'creator9000_monthly' } });
check('metadata-only plan with $1 paid is NOT granted', r.data.result === 'ignored_unverified_amount', JSON.stringify(r.data));
r = await hook('payment.succeeded', { id: `pay_meta2_${run}`, variant_id: 'plan_someOtherProduct', final_amount: 1, metadata: { nind_user_id: C.user.user_id, nind_topup: '1000' } });
check('metadata-only top-up with $1 paid is NOT granted', r.data.result === 'ignored_unverified_amount' || r.data.result === 'ignored_unknown_topup', JSON.stringify(r.data));
r = await hook('membership.activated', { id: `mem_foreign_${run}`, plan_id: 'plan_someOtherProduct', status: 'active', metadata: { nind_user_id: C.user.user_id } });
check('foreign-product membership ignored', r.data.result === 'ignored_foreign_variant', JSON.stringify(r.data));
r = await hook('membership.went_valid', { id: `mem_nov_${run}`, status: 'active', metadata: { nind_user_id: C.user.user_id } });
me = await req('/api/auth/me', { cookie: C.cookie });
check('"active" membership without a plan does not activate', me.data.user?.subscription_status !== 'active', JSON.stringify({ r: r.data, s: me.data.user?.subscription_status }));

// ---------------------------------------------------------------- 6. misc
const st = await req('/api/subscription/status/chk_doesnotexist');
check('unknown checkout status 404', st.status === 404);
// welcome credits only once per mailbox
const D1 = await signup(`nin33.d+one-${run}@gmail.com`.replace('+one-' + run, ''));
const dEmail = `nin33d${run}@gmail.com`;
const D = await signup(dEmail);
const firstCredits = D.user?.credits;
await req('/api/auth/me', { method: 'DELETE', cookie: D.cookie });
const D2 = await signup(dEmail);
check('re-created account gets no second welcome bonus', firstCredits > 0 && D2.user?.credits === 0, `${firstCredits} -> ${D2.user?.credits}`);
const D3 = await signup(`nin33d${run}+x@gmail.com`);
check('+alias of an existing mailbox gets no welcome bonus', D3.user?.credits === 0, D3.user?.credits);
// visitor records capped per IP
let cookies = 0; const vip = ip();
for (let i = 0; i < 25; i++) { const x = await fetch(BASE + '/some/page', { headers: { accept: 'text/html', 'x-forwarded-for': vip, 'user-agent': 'Mozilla/5.0 test' } }); if ((x.headers.getSetCookie?.() || []).some((c) => c.startsWith('nind_vid=') || c.includes('vid'))) cookies++; }
check('new visitor records rate-limited per IP', cookies <= 20, cookies);
// verify-code brute force budget per mailbox
const V = `nin33-v-${run}@example.invalid`;
let last;
for (let i = 0; i < 16; i++) last = await req('/api/auth/verify-code', { method: 'POST', body: { email: V, code: String(100000 + i) }, headers: { 'x-forwarded-for': ip() } });
check('wrong-code budget per e-mail enforced across IPs', last.status === 429, last.status);
const big = await req('/api/support', { method: 'POST', body: { email: 'a@b.co', message: 'x'.repeat(300 * 1024) } });
check('JSON body > 256kb rejected', big.status === 413, big.status);
const hdr = await fetch(BASE + '/api/auth/me');
check('security headers present', hdr.headers.get('x-content-type-options') === 'nosniff' && !!hdr.headers.get('referrer-policy') && !!hdr.headers.get('x-frame-options') && !hdr.headers.get('access-control-allow-origin'), [...hdr.headers.keys()].join(','));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
