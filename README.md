# nind ai

Create video content. Edit video content. With nind AI.

React 19 + Vite front end, Express API (`server.ts`, run with `tsx`), ffmpeg rendering, OpenRouter models, local Python helpers (faster-whisper, rembg, fontTools/Pillow).

## Run locally

```bash
npm install
python3 -m venv pyenv && pyenv/bin/pip install -r tools/requirements.txt   # not ".venv": dot-folders can be wiped on box rebuilds
cp .env.example .env   # set OPENROUTER_API_KEY and MEDIA_PYTHON=pyenv/bin/python (absolute path is safest)
npm run build && npm start          # production (serves dist/) on $PORT
# or: npm run dev                   # Vite middleware
```
ffmpeg/ffprobe must be on PATH.

## Pipelines

* **Create** (`POST /api/video/generate`): script → TTS → whisper word timing → per-scene media (relevance-checked stock video/photo, photoreal AI photo fallback) → overlays → word-synced subtitles + headline captions.
  `level`: `low` (stock first, ≤2 cheap AI photos), `default`, `high` (`openai/gpt-audio`, HD stock, stricter vision threshold, more AI photos).
* **Edit a created video** (`POST /api/video/:id/modify`): the request is turned into minimal JSON ops (`style`, `replace_visual`, `set_overlay`, `set_headline`, `narration`, `voice`, …) and only changed assets are re-made; scene clips are cached, voice/timings are reused. A failed edit keeps the previous video.
* **Edit the user's own footage** (generate with `source_video_url`): normalise to 9:16, whisper transcript, planned headlines / popup photo cards (rounded, square) / fullscreen stock cut-aways / sticker overlays, original audio kept; `translate_to` gives translated subtitles or AI dubbing.
* Caption fonts (OFL, bundled in `fonts/`): Inter, Montserrat, Roboto, Oswald, Bebas Neue, Playfair Display, Anton. Highlight colour, subtitle/headline colour and size can be changed by edit request.

## Credits

$0.01 of real API cost = 1 credit, charged after the job; each job has a spending budget = the user's available balance (capped per level), so a welcome user with 10 credits can always finish a video (fewer AI images when the balance is low).

## Environment

| var | default | |
|---|---|---|
| `OPENROUTER_API_KEY` | – | required |
| `MEDIA_PYTHON` | `python3` | python with the helpers' packages |
| `PEXELS_API_KEY`, `PIXABAY_API_KEY` | – | optional stock sources (Wikimedia + Openverse need no key) |
| `SCRIPT_MODEL` / `TTS_MODEL` / `TTS_MODEL_HIGH` / `IMAGE_MODEL` / `IMAGE_MODEL_LOW` / `OVERLAY_IMAGE_MODEL` / `VISION_MODEL` | gpt-4o-mini / gpt-audio-mini / gpt-audio / gemini-3.1-flash-image / gemini-2.5-flash-image / gemini-2.5-flash-image / gemini-2.5-flash-lite | |
| `WHISPER_MODEL` | `base` | |
| `WELCOME_CREDITS` | 10 | |
| `MIN_GENERATION_CREDITS` / `MIN_EDIT_CREDITS` | 10 / 3 | |
| `WHOP_API_KEY` | – | Whop company API key (checkout links with the user id in metadata) |
| `WHOP_WEBHOOK_SECRET` | – | signing secret (`ws_…`) of the Whop webhook |
| `PUBLIC_URL` | request host | e.g. `https://nind.pro`, used for the post-checkout redirect |
| `WHOP_PLAN_*` | built-in ids | optional plan id overrides (see `.env.example`) |
| `WHOP_TOPUP_CHECKOUT_URL` | – | top-up checkout (TODO: Top Up prices not set yet; `/api/topup` is a stub) |
| `PORT` | 3000 | |
| `MODERATION_MODEL` | `google/gemini-2.5-flash-lite` | prompt safety classifier |
| `NSFW_BLOCK_THRESHOLD` / `NSFW_SOFT_THRESHOLD` / `NSFW_MAX_FRAMES` | 0.8 / 0.6 / 24 | local NSFW check (see Content moderation) |
| `NSFW_FAIL_CLOSED` / `MODERATION_DISABLED` | 0 / 0 | |

## Content moderation

`moderation.ts` + `tools/nsfw_check.py`. Runs before any credits are reserved; a blocked request returns `422 {error: "content_policy"}` with "This request violates our content policy." and is never charged.

- **Prompts** (create, edit, translate): local keyword filter for sexual content involving minors (blocks with no API call, always fail-closed), then `MODERATION_MODEL` with strict JSON `{allowed, category}` — categories `sexual_minors, sexual_explicit, sexual_deepfake, violent_gore, extremism, dangerous_instructions, hate_harassment, self_harm, fraud_deception`. ~300–400 ms, ~$0.00004 per uncached check; in-memory cache by SHA-256 of the prompt (7 days, 5000 entries). If the classifier errors or times out (15 s) the prompt is **allowed** and logged `[MOD] ... fail-open`.
- **Media**: Falconsai/nsfw_image_detection (ViT) as int8 ONNX (`onnx-community/nsfw_image_detection-ONNX`, ~85 MB, onnxruntime CPU, ~300 MB RAM per check, max 2 at once). Uploaded images, uploaded videos (12 evenly spaced frames + keyframes, max 24, 224 px) and AI-generated images. Blocked if any frame ≥ `NSFW_BLOCK_THRESHOLD` (0.8) or 2+ frames ≥ `NSFW_SOFT_THRESHOLD` (0.6); blocked uploads are deleted, blocked generated images are dropped (the scene falls back to stock). ~0.6 s per image, ~4.5 s per 1-minute 1080p HEVC video on 4 threads. Checker crash → allowed + logged (set `NSFW_FAIL_CLOSED=1` to block instead).
- **Strikes** (`users.*.mod_violations` in `data/db.json`): 3 violations in 24 h → creating/uploading paused 24 h (`mod_blocked_until`); 10 total → `mod_flagged: true` (disabled until an admin removes it). Search the log for `[MOD] ADMIN REVIEW`.

## Subscriptions (Whop)

Whop business **nind ai** (`biz_Vu32WsCrgz7wrb`), product **nind ai** (`prod_J9aUbijk5FI0G`). Plans (USD, from the Upgrade page; annual = monthly-equivalent annual price × 12, billed yearly):

| plan | credits / month | monthly | annual |
|---|---|---|---|
| Starter | 500 | $20 `plan_PEoFZUohfP7EQ` | $192 `plan_qhQsIcxcgw0K7` |
| Creator | 3000 | $69 `plan_TZOKWqftoUoDz` | $708 `plan_SbX1qP2M1PTDU` |
| Creator | 6000 | $119 `plan_8vgWPQY7cWOQB` | $1188 `plan_O1UuonQls7oeJ` |
| Creator | 9000 | $199 `plan_YCo3Tg5Bfz1gx` | $2028 `plan_xWkQKn3P9WH0Y` |

Flow: Upgrade → `POST /api/subscription/checkout` creates a Whop checkout configuration with metadata `{ nind_user_id, nind_plan }` (needs `WHOP_API_KEY`; without it the plain plan link is used and the buyer is matched by e-mail) → Whop checkout → redirect to `/subscription/success?session_id=…`, which polls `/api/subscription/status/:id`.

Webhook `POST /api/webhooks/whop` (Standard Webhooks signature with `WHOP_WEBHOOK_SECRET`, 5-minute timestamp tolerance, idempotent by `webhook-id` and payment id):
- `payment.succeeded` → activates the plan and starts a new credit month: unused subscription credits expire, purchased/welcome credits stay, plan credits are added. Monthly renewals do this every month; annual plans are refilled monthly by a timer.
- `membership.activated` / `membership.updated` → status sync (`past_due`, cancel at period end).
- `membership.updated` with `canceled` / `expired` (or `membership.deactivated`) → back to Free, subscription credits removed.
- Payments that can't be mapped to a user are kept in `db.whop_unmatched`.

Register after deploy: Whop dashboard → Developer → Webhooks → URL `https://nind.pro/api/webhooks/whop`, events `payment.succeeded`, `membership.activated`, `membership.updated` (and `membership.deactivated` if offered), API version v1; put its secret into `WHOP_WEBHOOK_SECRET`.

## Admin panel (hidden)

- `npm run admin:setup` creates a random secret URL path, a strong password (bcrypt hash) and a TOTP 2FA secret.
  It writes `ADMIN_PATH`, `ADMIN_PASSWORD_HASH`, `ADMIN_TOTP_SECRET` into `.env` and the plain credentials + authenticator QR
  into `../secrets/` (chmod 600). Nothing is printed. Restart the server afterwards.
- `npm run build` also builds the panel (`admin-dist/`, separate bundle; the public app contains no admin code).
- The panel lives only at `https://<host><ADMIN_PATH>/`: no links, `noindex`, and every other request there
  (and every admin API call without a session) gets exactly the same response as any unknown URL.
- Sign-in: password + 6-digit authenticator code; lockout after 5 wrong tries per IP; 2 h session (30 min idle).
- Stats come from `data/db.json`: users, generations, subscriptions, Whop payments (`payments_log`),
  and first-party anonymous visitor counting (`nvid` cookie, no third-party analytics).

### Starter intro price ($12.99 first month)

- Whop: hidden price `plan_5IlRn4PkZTBhK` on the nind ai product: `initial_price` 12.99 paid at checkout,
  then a 30-day period, then `renewal_price` 20 every 30 days (tax included, local currency off). No promo code.
  The regular Starter price `plan_PEoFZUohfP7EQ` ($20/mo) is unchanged and used whenever the offer is off.
- The server picks the price per checkout request: intro only if the offer is on, used < limit, and the user
  never subscribed / never used the intro before; otherwise the regular $20 price.
- Used slots = distinct users whose first payment on the intro price arrived through the Whop webhook
  (`payments_log` entries with `promo: true`, never less than `starter_promo_count`). Renewals do not count.
- Admin panel > Finance > "Starter intro price": Live / Off / Limit reached, used N / limit, editable limit,
  "Back to $20" and "Turn on $12.99". Stored in `db.json` (`intro_settings`).
- Public `GET /api/subscription/offer` returns only `introActive` (+ the signed-in user's eligibility), no counts.

### Watermark (free + $12.99 intro month)

- `watermark.ts` burns the nind logo into the delivered MP4 for users without an active paid period and for the
  $12.99 intro month: 6 s per position, top-right -> middle-left -> bottom-right, repeating; blur+fade in/out.
- Frames: `assets/watermark/` (built by `tools/make-watermark.py`). The clean master is kept in `uploads/work_<id>/`
  (never served); the first $20+ payment swaps every watermarked video of that user for its clean master.

### Admin finance: profit

- Finance > Profit: revenue, Whop fees, affiliate commission, taxes/other Whop deductions, API cost, net profit.
- Fees/affiliate: actual fee lines per payment (`GET /payments/{id}/fees`, synced in the background); before a payment
  is synced: estimate `ADMIN_EST_WHOP_FEE_PCT` (2.7) % + `ADMIN_EST_WHOP_FEE_FIXED` ($0.30), affiliate `ADMIN_AFFILIATE_PCT` (30) % of referred sales.
- API cost: OpenRouter `usage.cost` recorded per finished job/edit (`api_cost_log`); the panel also shows the key's
  total OpenRouter spend (`GET /api/v1/key`) as a cross-check.


## Deploy (production)

Needs: Node 20+ (tested on 24), ffmpeg/ffprobe on PATH, Python 3.10+ for the media helpers, ~4 GB RAM per concurrent render (`MAX_CONCURRENT_JOBS`).

```bash
npm ci
python3 -m venv pyenv && pyenv/bin/pip install -r tools/requirements.txt   # MEDIA_PYTHON=pyenv/bin/python
cp .env.example .env    # fill OPENROUTER_API_KEY, WHOP_*, GOOGLE_*, SMTP_*, PUBLIC_URL=https://your.domain
npm run admin:setup     # ADMIN_PATH / password hash / TOTP (credentials go to ../secrets/, chmod 600)
npm run build           # dist/ (site) + admin-dist/ (hidden admin)
npm start               # NODE_ENV=production tsx server.ts, listens on PORT
```

On start the log must show `✅ media helpers OK` and no `⚠️` lines (SMTP, PUBLIC_URL, WHOP_WEBHOOK_SECRET, GOOGLE_CLIENT_ID). `GET /api/health` returns `{"ok":true}` for uptime checks.

Reverse proxy (TLS) in front, on the same host, e.g. nginx:

```nginx
server {
  listen 443 ssl http2;
  server_name nind.pro;
  client_max_body_size 510m;          # uploads up to 500 MB
  proxy_read_timeout 300s;
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

The app trusts `X-Forwarded-*` only from loopback/private proxies by default (`TRUST_PROXY` to change), so bind the app to localhost or firewall the port. Behind Cloudflare set `TRUST_PROXY` to the hop count.

Run it under systemd (`Restart=always`, `WorkingDirectory=` this folder, `EnvironmentFile=.env`) or pm2. Whop webhook: `https://<domain>/api/webhooks/whop` (events `payment.succeeded`, `membership.*`), secret in `WHOP_WEBHOOK_SECRET`.

Data lives in `data/db.json` (single JSON file, atomic writes, daily snapshots in `data/backups/`, 14 kept) and `uploads/`. Back both up off the machine. Run one server process only (the JSON database is not multi-process safe).

Finished videos are kept for a plan-based period (defaults: free 7 days, $12.99 intro 14 days, Starter / Starter+ 30 days, Creator 90 days), counted from creation. A downgrade or expiry shortens the window but never wipes instantly (at least 3 days' grace). The first time the cleanup runs, videos already past the new window also get that grace, so deploying the feature does not wipe existing libraries immediately. The daily cleanup (also at startup) removes expired files and marks the project deleted; billing and credit history stay. Defaults are in `.env`; the admin panel (Finance) can change them. `data/backups/` snapshots younger than 14 days are never deleted by this job.


## Security

What the server enforces (offline checks: `npx tsx tools/test-security.ts`):

- **Sessions**: random `nsn_` tokens stored hashed, 60-day expiry, kept in an `HttpOnly; SameSite=Lax` cookie (`Secure` on https). JavaScript never sees them. State-changing requests authenticated by the cookie must come from our own origin (Origin / Sec-Fetch-Site check), otherwise they count as signed out (CSRF). `POST /api/auth/logout` revokes the session, `POST /api/auth/logout-all` revokes every session of the account. API scripts may still use `Authorization: Bearer`; the token is only returned in JSON when the request sends `X-Nind-Token: 1`. Older browsers' localStorage tokens are moved into the cookie once (`POST /api/auth/migrate`) and deleted.
- **E-mail codes**: 6 digits, 15 min, 5 tries per code, at most 15 wrong guesses per mailbox per day (all IPs together), send limits per mailbox and IP. The dev code `123456` needs `DEV_AUTH_CODES=1` + non-production + non-https.
- **Google sign-in**: PKCE + state cookie; the one-time ticket only works in the browser that finished the flow (binding cookie); provider error text is never reflected.
- **Files**: uploads must be real media (magic bytes, ffprobe demuxer allow-list, no playlists/concat lists, max 3 h, max 8192 px / 35 MP frames, 50 MP images), max 500 MB (8 MB per chunk), per-user daily volume, refused when the disk is nearly full, probed at most 3 at a time. Generation/edit requests may only reference the caller's own uploads (ownership is recorded per file); work folders, clean masters and other users' files are unreachable. Uploads are served with a sandbox CSP.
- **ffmpeg**: no shell anywhere; every ffmpeg input is restricted to `file,pipe` protocols; caption text can't inject ASS override tags.
- **Stock downloads (SSRF)**: allow-listed stock hosts only, default ports, public IPs only (checked at connect time, every redirect re-checked), size and time caps, playlists refused.
- **Payments**: Whop webhooks are signature + timestamp verified and de-duplicated; a payment that only matches by metadata (unknown price id) must cover the plan/pack price; memberships of other Whop products are ignored; "active" never lifts the watermark without a real nind plan.
- **Privacy**: a shared video link returns an allow-list (title, video, poster, status...) only; owner views never contain server paths; user objects never contain IP/device hashes or Whop ids; error messages are scrubbed.
- **Abuse**: global per-IP API budget, per-route limits (codes, generation, uploads, checkout, support), 256 KB JSON bodies, slow-client timeouts, capped visitor and support tables, welcome credits once per mailbox (no repeat after deleting the account, no `+alias`/dot tricks).
- **Headers**: nosniff, Referrer-Policy, X-Frame-Options, Permissions-Policy, COOP, HSTS on https, CSP in production (no inline scripts), no CORS. Source maps are not built.
- **Dev server**: in development the Vite middleware only serves `/src`, Vite internals and `public/` (never `data/`, `uploads/`, server code or package files). On an https `PUBLIC_URL` the built `dist/` is served even if `NODE_ENV` was forgotten.
- **Database**: one process per `data/` (lock file), atomic + fsynced writes, falls back to the newest daily backup if `db.json` is unreadable.

Deploy checklist: `NODE_ENV=production`, `PUBLIC_URL=https://...`, `HOST=127.0.0.1` behind nginx, firewall everything but 80/443 (and SSH), never set `DEV_AUTH_CODES`, set `WHOP_WEBHOOK_SECRET`, SMTP, `REFERRAL_SALT`, `TRUST_PROXY` matching your proxy, copy `data/` + `uploads/` off the machine regularly, and add nginx limits:

```nginx
limit_req_zone $binary_remote_addr zone=api:10m rate=10r/s;
server {
  # ... (plus the proxy_set_header lines above in every location)
  client_body_timeout 30s; client_header_timeout 15s; send_timeout 60s; keepalive_timeout 15s;
  location /api/ { limit_req zone=api burst=60 nodelay; proxy_pass http://127.0.0.1:3000; }
  location ~ ^/api/upload { client_max_body_size 510m; proxy_request_buffering off; proxy_pass http://127.0.0.1:3000; }
}
```

## Referral program

- Every account has a stable invite code; the Upgrade page shows a "Get 35% Off / Invite someone" banner and an invite popup
  with `https://<your origin>/?ref=CODE`.
- `?ref=` is kept for 30 days (localStorage + cookie `nind_ref`) and sent when a NEW account is created (e-mail code or Google sign-in).
  A random per-browser id (`nind_device`) is sent too.
- Each qualifying signup gives the inviter one reward. A reward unlocks the existing hidden Starter intro price
  (`WHOP_PLAN_STARTER_INTRO`, $12.99 first 30 days, then $20), first purchase only, with the watermark. Rewards are not limited by the intro slot cap.
  The reward is consumed only by the Whop webhook on the paid intro payment (keyed by the Whop membership), never at checkout.
- Anti-abuse: existing accounts and self/alias e-mails (+tags, Gmail dots) never count; disposable domains blocked; same IP or device
  as the inviter or as an earlier referral blocked; max 5 rewards per inviter per day and 100 in total. IPs and device ids are stored only as salted hashes.
- Admin panel: "Referral program" card with counts. Unit checks: `npx tsx tools/test-referral.ts`.
