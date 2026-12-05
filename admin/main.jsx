import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./admin.css";

// All calls are relative to the panel page, so the secret path never appears in this code.
const TZ = -new Date().getTimezoneOffset();
let CSRF = "";
async function api(pathname, opts = {}) {
  const res = await fetch(`api/${pathname}`, {
    credentials: "same-origin",
    ...opts,
    headers: { ...(opts.body ? { "Content-Type": "application/json" } : {}), ...(CSRF ? { "X-CSRF": CSRF } : {}), ...(opts.headers || {}) },
  });
  const isJson = (res.headers.get("content-type") || "").includes("application/json");
  if (!isJson) { const e = new Error("unauthorized"); e.auth = true; throw e; }
  const data = await res.json();
  if (!res.ok) { const e = new Error(data.message || data.error || "error"); e.status = res.status; throw e; }
  return data;
}

// ------------------------------------------------------------------ formatting
const nf = new Intl.NumberFormat("en-US");
const fmtNum = (n) => nf.format(Math.round(n || 0));
const fmtUsd = (n, d = 2) => `$${(n || 0).toLocaleString("en-US", { minimumFractionDigits: n % 1 ? d : 0, maximumFractionDigits: d })}`;
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: new Date(iso).getFullYear() !== new Date().getFullYear() ? "numeric" : undefined }) : "-");
const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "-");
const PERIODS = [
  { id: "7", label: "7 days" },
  { id: "30", label: "30 days" },
  { id: "90", label: "90 days" },
  { id: "all", label: "All time" },
];
const TABS = [
  { id: "live", label: "Live" },
  { id: "total", label: "Total users" },
  { id: "registered", label: "Registered" },
  { id: "generators", label: "1+ generation" },
  { id: "subscribers", label: "Subscribers" },
];
const TAB_HINT = {
  live: "Daily active visitors · now = active in the last 5 min",
  total: "New visitors and sign-ups per day",
  registered: "New registrations per day",
  generators: "Users who made their first generation",
  subscribers: "New active subscriptions",
};

// ------------------------------------------------------------------ icons
const I = {
  cal: (p) => (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...p}><rect x="3" y="4.5" width="18" height="16.5" rx="3" /><path d="M3 9.5h18M8 2.5v4M16 2.5v4" /></svg>),
  search: (p) => (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" {...p}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>),
  users: (p) => (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" {...p}><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20c.6-3.6 3.3-5.5 6.5-5.5s5.9 1.9 6.5 5.5" /><path d="M15.5 4.8a3.5 3.5 0 0 1 0 6.4M18 14.8c2 .7 3.2 2.5 3.5 5.2" /></svg>),
  check: (p) => (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" {...p}><circle cx="12" cy="12" r="9" /><path d="m8.2 12.3 2.6 2.6 5-5.4" /></svg>),
  wallet: (p) => (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" {...p}><rect x="3" y="6" width="18" height="14" rx="3" /><path d="M3 10h18M16 15h2" /><path d="M6 6V5a2 2 0 0 1 2-2h9" /></svg>),
  out: (p) => (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...p}><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3" /><path d="M10 17l-5-5 5-5M5 12h11" /></svg>),
  refresh: (p) => (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...p}><path d="M20 11a8 8 0 1 0-2.3 5.7" /><path d="M20 4v7h-7" /></svg>),
  lock: (p) => (<svg viewBox="0 0 24 24" fill="currentColor" {...p}><path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" /></svg>),
};

// ------------------------------------------------------------------ chart
function niceMax(v) {
  if (v <= 0) return 20;
  const steps = [2, 4, 6, 10, 20, 40, 60, 100, 200, 400, 600, 1000, 2000, 4000, 6000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000];
  return steps.find((s) => s >= v) || Math.ceil(v / 1e6) * 1e6;
}
/** Monotone cubic (Fritsch-Carlson): smooth like the reference, never dips below 0 between points. */
function smoothPath(pts) {
  const n = pts.length;
  if (!n) return "";
  if (n === 1) return `M${pts[0][0]},${pts[0][1]}`;
  const dx = [], dy = [], m = [];
  for (let i = 0; i < n - 1; i++) { dx.push(pts[i + 1][0] - pts[i][0]); dy.push(pts[i + 1][1] - pts[i][1]); m.push(dy[i] / dx[i]); }
  const t = [m[0]];
  for (let i = 1; i < n - 1; i++) t.push(m[i - 1] * m[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / m[i - 1] + (dx[i] + 2 * dx[i - 1]) / m[i]));
  t.push(m[n - 2]);
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += `C${(pts[i][0] + h).toFixed(1)},${(pts[i][1] + t[i] * h).toFixed(1)} ${(pts[i + 1][0] - h).toFixed(1)},${(pts[i + 1][1] - t[i + 1] * h).toFixed(1)} ${pts[i + 1][0].toFixed(1)},${pts[i + 1][1].toFixed(1)}`;
  }
  return d;
}
function xLabel(ts, period, step) {
  const d = new Date(ts);
  if (period === "7") return d.toLocaleDateString("en-US", { weekday: "short" });
  if (step >= 30) return d.toLocaleDateString("en-US", { month: "short", year: "2-digit" });
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function LineChart({ series, previous, labels, period, step, theme = "dark", color = "#F0457E", money = false, height = 190 }) {
  const wrapRef = useRef(null);
  const [w, setW] = useState(360);
  const [hover, setHover] = useState(null);
  useEffect(() => {
    const el = wrapRef.current; if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(240, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const vals = series || [];
  const prev = previous || null;
  const max = niceMax(Math.max(0, ...vals, ...(prev || [])));
  const padL = money ? 44 : 32, padR = 8, padT = 10, padB = 26;
  const H = height, iw = w - padL - padR, ih = H - padT - padB;
  const n = Math.max(1, vals.length);
  const xAt = (i) => padL + (n === 1 ? iw / 2 : (i * iw) / (n - 1));
  const yAt = (v) => padT + ih - (v / max) * ih;
  const pts = vals.map((v, i) => [xAt(i), yAt(v)]);
  const ppts = prev ? prev.map((v, i) => [xAt(i), yAt(v)]) : null;
  const line = smoothPath(pts);
  const area = pts.length > 1 ? `${line}L${pts[pts.length - 1][0].toFixed(1)},${padT + ih}L${pts[0][0].toFixed(1)},${padT + ih}Z` : "";
  const ticks = [0, max / 2, max];
  const fmtTick = (v) => (money ? (v >= 1000 ? `$${v / 1000}K` : `$${v}`) : v >= 1000 ? `${v / 1000}K` : String(v));
  const labelIdx = n <= 1 ? [0] : [0, Math.round((n - 1) / 3), Math.round((2 * (n - 1)) / 3), n - 1];
  const dark = theme === "dark";
  const grid = dark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.08)";
  const text = dark ? "rgba(255,255,255,0.55)" : "rgba(0,0,0,0.45)";
  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left;
    const i = Math.max(0, Math.min(n - 1, Math.round(((x - padL) / Math.max(1, iw)) * (n - 1))));
    setHover(i);
  };
  const gid = useMemo(() => `g${Math.random().toString(36).slice(2, 8)}`, []);
  return (
    <div className="chart" ref={wrapRef} style={{ height: H }}>
      <svg width={w} height={H} onPointerMove={onMove} onPointerLeave={() => setHover(null)} onPointerDown={onMove} role="img" aria-label="chart">
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity={dark ? 0.28 : 0.18} />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        {ticks.map((v, i) => (
          <g key={i}>
            <line x1={padL} x2={w - padR} y1={yAt(v)} y2={yAt(v)} stroke={grid} strokeWidth="1" />
            <text x={padL - 8} y={yAt(v) + 4} textAnchor="end" fill={text} fontSize="12">{fmtTick(v)}</text>
          </g>
        ))}
        {labelIdx.map((i, k) => (
          <text key={k} x={xAt(i)} y={H - 6} textAnchor={k === 0 ? "start" : k === labelIdx.length - 1 ? "end" : "middle"} fill={text} fontSize="12">{labels?.[i] != null ? xLabel(labels[i], period, step) : ""}</text>
        ))}
        {ppts && ppts.length > 1 && <path d={smoothPath(ppts)} fill="none" stroke={dark ? "rgba(255,255,255,0.45)" : "rgba(0,0,0,0.3)"} strokeWidth="2" strokeDasharray="3 5" strokeLinecap="round" />}
        {area && <path d={area} fill={`url(#${gid})`} className="chart-area" />}
        <path d={line} fill="none" stroke={color} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" className="chart-line" pathLength="1" key={`${period}-${vals.join(",")}`} />
        {hover != null && pts[hover] && (
          <g>
            <line x1={pts[hover][0]} x2={pts[hover][0]} y1={padT} y2={padT + ih} stroke={grid} strokeWidth="1" />
            <circle cx={pts[hover][0]} cy={pts[hover][1]} r="5" fill={color} stroke={dark ? "#000" : "#fff"} strokeWidth="2" />
          </g>
        )}
      </svg>
      {hover != null && pts[hover] && (
        <div className={`chart-tip ${dark ? "" : "light"}`} style={{ left: Math.min(w - 120, Math.max(0, pts[hover][0] - 60)) }}>
          <b>{money ? fmtUsd(vals[hover]) : fmtNum(vals[hover])}</b>
          {prev && <span className="muted"> vs {money ? fmtUsd(prev[hover]) : fmtNum(prev[hover])}</span>}
          <div className="muted">{labels?.[hover] ? new Date(labels[hover]).toLocaleDateString("en-US", { month: "short", day: "numeric" }) + (step === 7 ? " (week)" : step >= 30 ? " (30 days)" : "") : ""}</div>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ login
function Login({ onDone }) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setErr("");
    try {
      const r = await api("login", { method: "POST", body: JSON.stringify({ password, code }) });
      CSRF = r.csrf;
      setPassword(""); setCode("");
      onDone();
    } catch (e2) {
      setErr(e2.status === 429 ? "Too many attempts. Try again later." : "Invalid password or code.");
      setCode("");
    } finally { setBusy(false); }
  };
  return (
    <div className="login">
      <form className="login-card" onSubmit={submit} autoComplete="off">
        <div className="login-lock"><I.lock width="20" height="20" /></div>
        <h1>Sign in</h1>
        <p className="muted">Password and the 6-digit code from your authenticator app.</p>
        <input className="field" type="password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" autoFocus data-testid="adm-password" />
        <input className="field code" inputMode="numeric" pattern="[0-9]*" maxLength={6} placeholder="000000" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} autoComplete="one-time-code" data-testid="adm-code" />
        {err && <div className="login-err" role="alert">{err}</div>}
        <button className="btn-white" type="submit" disabled={busy || !password || code.length !== 6} data-testid="adm-login">{busy ? "Checking..." : "Sign in"}</button>
      </form>
    </div>
  );
}

// ------------------------------------------------------------------ dashboard
const initials = (u) => {
  const s = (u.name || u.username || u.email || "?").replace(/@.*/, "").trim();
  const parts = s.split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] || "?") + (parts[1]?.[0] || parts[0]?.[1] || "")).toUpperCase();
};
const AVATAR_COLORS = ["#C04FD6", "#F0457E", "#3B82F6", "#10B981", "#F59E0B", "#6366F1", "#EF4444", "#14B8A6"];
const colorFor = (id) => AVATAR_COLORS[[...String(id)].reduce((a, c) => a + c.charCodeAt(0), 0) % AVATAR_COLORS.length];

function Empty({ icon, title, text }) {
  return (
    <div className="empty" data-testid="adm-empty">
      <div className="empty-ico">{icon}</div>
      <div className="empty-title">{title}</div>
      <div className="empty-text">{text}</div>
    </div>
  );
}

function UserRow({ u, mode }) {
  return (
    <div className="urow" data-testid="adm-user">
      <div className="avatar" style={{ background: colorFor(u.id) }}>{initials(u)}</div>
      <div className="urow-main">
        <div className="urow-top">
          <span className="urow-name">{u.name || u.username || u.email}</span>
          <span className={`plan ${u.subscribed ? "paid" : ""}`}>{u.plan}</span>
        </div>
        <div className="urow-sub">{u.username ? `@${u.username}` : ""}{u.username && u.email ? " · " : ""}{u.email}</div>
        <div className="urow-meta">
          <span>{fmtNum(u.credits)} credits</span>
          <span>{u.generations} gen</span>
          {mode === "top" ? <span>{fmtUsd(u.paid_usd || u.monthly_usd)}{u.paid_usd ? " paid" : "/mo"}</span> : null}
          <span>{mode === "subs" || mode === "top" ? `Sub ${fmtDate(u.subscribed_at)}` : `Joined ${fmtDate(u.created_at)}`}</span>
        </div>
      </div>
    </div>
  );
}

function BaseTab({ users }) {
  const [q, setQ] = useState("");
  const [chip, setChip] = useState("new");
  const list = useMemo(() => {
    let l = users || [];
    const s = q.trim().toLowerCase();
    if (s) l = l.filter((u) => [u.name, u.username, u.email].some((x) => (x || "").toLowerCase().includes(s)));
    if (chip === "new") l = [...l].sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0));
    if (chip === "subs") l = l.filter((u) => u.subscribed).sort((a, b) => Date.parse(b.subscribed_at || 0) - Date.parse(a.subscribed_at || 0));
    if (chip === "top") l = l.filter((u) => u.subscribed || u.paid_usd > 0).sort((a, b) => b.paid_usd - a.paid_usd || b.monthly_usd - a.monthly_usd);
    return l;
  }, [users, q, chip]);
  const chips = [
    { id: "new", label: "New registered" },
    { id: "subs", label: "New subscribers" },
    { id: "top", label: "Top subscribers" },
  ];
  return (
    <>
      <label className="search">
        <I.search width="20" height="20" />
        <input placeholder="Search by username or email" value={q} onChange={(e) => setQ(e.target.value)} data-testid="adm-search" />
      </label>
      <div className="chips" role="tablist">
        {chips.map((c) => (
          <button key={c.id} type="button" className={`chip ${chip === c.id ? "on" : ""}`} onClick={() => setChip(c.id)} data-testid={`adm-chip-${c.id}`}>{c.label}</button>
        ))}
      </div>
      {users == null ? <div className="loading">Loading...</div> : list.length === 0 ? (
        <Empty icon={<I.users width="24" height="24" />} title={q ? "Nothing found" : chip === "new" ? "No users yet" : "No subscribers yet"} text={q ? "Try another username or email." : "Check back later. New people will show up here."} />
      ) : (
        <>
          <div className="list-count">{list.length} {list.length === 1 ? "user" : "users"}</div>
          <div className="ulist">{list.slice(0, 300).map((u) => <UserRow key={u.id} u={u} mode={chip} />)}</div>
        </>
      )}
    </>
  );
}

// Starter intro price ($12.99 first month, then $20) for the first N first-time subscribers.
function IntroCard() {
  const [st, setSt] = useState(null);
  const [limit, setLimit] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    api("intro").then((r) => { setSt(r); setLimit(String(r.limit)); }).catch(() => setErr("Could not load"));
  }, []);
  const save = async (patch) => {
    setBusy(true); setErr("");
    try { const r = await api("intro", { method: "POST", body: JSON.stringify(patch) }); setSt(r); setLimit(String(r.limit)); }
    catch (e) { setErr(e.message === "bad_limit" ? "Enter a whole number" : "Could not save"); }
    finally { setBusy(false); }
  };
  if (!st) return <div className="intro-card" data-testid="adm-intro">{err || "Loading..."}</div>;
  const pct = st.limit > 0 ? Math.min(100, (st.used / st.limit) * 100) : 100;
  const status = st.active ? "Live" : !st.enabled ? "Off" : "Limit reached";
  const limitDirty = limit.trim() !== String(st.limit);
  return (
    <div className="intro-card" data-testid="adm-intro">
      <div className="intro-head">
        <div>
          <div className="intro-title">Starter intro price</div>
          <div className="intro-sub">{st.active ? `New subscribers pay ${fmtUsd(st.price)} for the first month, then ${fmtUsd(st.regular)}/mo` : `Starter costs ${fmtUsd(st.regular)}/mo for everyone`}</div>
        </div>
        <span className={`intro-badge ${st.active ? "on" : "off"}`} data-testid="adm-intro-status">{status}</span>
      </div>
      {!st.public_visible && <div className="intro-sub" data-testid="adm-intro-hidden">The $12.99 intro is shown only to users who earned it through an invite. Set INTRO_OFFER_ENABLED=1 on the server to show it to everyone again (first slots only).</div>}
      <div className="intro-usage">
        <div className="intro-usage-top"><span>Used slots</span><b data-testid="adm-intro-used">{fmtNum(st.used)} / {fmtNum(st.limit)}</b></div>
        <div className="intro-bar"><i style={{ width: `${pct}%` }} /></div>
      </div>
      <div className="intro-row">
        <label className="intro-limit">
          <span>Limit</span>
          <input inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value.replace(/[^0-9]/g, "").slice(0, 7))} data-testid="adm-intro-limit" />
        </label>
        {limitDirty && <button className="intro-btn ghost" disabled={busy || !limit} onClick={() => save({ limit: Number(limit) })} data-testid="adm-intro-save">Save</button>}
        <div className="intro-spacer" />
        {st.enabled ? (
          <button className="intro-btn dark" disabled={busy} onClick={() => save({ enabled: false })} data-testid="adm-intro-off">Back to {fmtUsd(st.regular)}</button>
        ) : (
          <button className="intro-btn dark" disabled={busy} onClick={() => save({ enabled: true })} data-testid="adm-intro-on">Turn on {fmtUsd(st.price)}</button>
        )}
      </div>
      {err && <div className="intro-err">{err}</div>}
    </div>
  );
}

// Revenue -> Whop fees -> affiliate -> taxes/other -> API cost -> net profit. "est." marks estimated parts.
function ProfitCard({ fin, period }) {
  const [scope, setScope] = useState("period");
  const pr = fin.profit?.[scope === "period" ? "period" : "all_time"];
  if (!pr) return null;
  const rates = fin.profit.rates || {};
  const est = (v) => (v > 0 ? <span className="est" title="Estimated">est. {fmtUsd(v)}</span> : null);
  const rows = [
    { k: "Revenue", v: pr.revenue, sub: `${fmtNum(pr.payments)} payments` },
    { k: "Whop fees", v: -pr.whop_fees, sub: pr.whop_fees_estimated > 0 ? <>actual {fmtUsd(pr.whop_fees_actual)} · {est(pr.whop_fees_estimated)}</> : "actual, from Whop", id: "fees" },
    { k: `Affiliate commission`, v: -pr.affiliate, sub: pr.affiliate_estimated > 0 ? <>actual {fmtUsd(pr.affiliate_actual)} · {est(pr.affiliate_estimated)}</> : `${rates.affiliate_pct ?? 30}% on referred sales`, id: "aff" },
    ...(pr.other > 0 ? [{ k: "Taxes & other Whop deductions", v: -pr.other, sub: "actual, from Whop" }] : []),
    { k: "API cost (OpenRouter)", v: -pr.api_cost, sub: "recorded per video and edit", id: "api" },
  ];
  const or = fin.openrouter;
  return (
    <div className="profit-card" data-testid="adm-profit">
      <div className="profit-head">
        <div className="sec-title" style={{ margin: 0 }}>Profit</div>
        <div className="mini-seg">
          <button type="button" className={scope === "period" ? "on" : ""} onClick={() => setScope("period")}>{PERIODS.find((p) => p.id === period)?.label}</button>
          <button type="button" className={scope === "all" ? "on" : ""} onClick={() => setScope("all")}>All time</button>
        </div>
      </div>
      <div className="profit-rows">
        {rows.map((r) => (
          <div className="profit-row" key={r.k} data-testid={r.id ? `adm-profit-${r.id}` : undefined}>
            <div className="profit-k"><span>{r.k}</span><small>{r.sub}</small></div>
            <b className={r.v < 0 ? "neg" : ""}>{r.v < 0 ? `−${fmtUsd(-r.v)}` : fmtUsd(r.v)}</b>
          </div>
        ))}
        <div className="profit-row total" data-testid="adm-profit-net">
          <div className="profit-k"><span>Net profit</span>{pr.revenue > 0 && <small>{Math.round((pr.net / pr.revenue) * 100)}% margin</small>}</div>
          <b className={pr.net < 0 ? "neg" : "pos"}>{pr.net < 0 ? `−${fmtUsd(-pr.net)}` : fmtUsd(pr.net)}</b>
        </div>
      </div>
      <p className="profit-note">
        Whop fees and affiliate commissions are read from each payment&apos;s fee lines on Whop ({fmtNum(pr.synced)} of {fmtNum(pr.payments)} synced). Until a payment is synced, fees are estimated at {rates.fee_pct ?? 2.7}% + {fmtUsd(rates.fee_fixed ?? 0.3)} and affiliate sales at {rates.affiliate_pct ?? 30}%.
        {or ? <> OpenRouter account spend (all usage of the key, incl. tests): today {fmtUsd(or.day ?? 0)}, this month {fmtUsd(or.month ?? 0)}, all time {fmtUsd(or.total ?? 0)}.</> : null}
      </p>
    </div>
  );
}


// Referral program: counts only (no e-mails, IPs or device ids).
function ReferralCard() {
  const [st, setSt] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => { api("referrals").then(setSt).catch(() => setErr("Could not load")); }, []);
  if (!st) return <div className="intro-card" data-testid="adm-referral">{err || "Loading..."}</div>;
  const rows = [
    ["Signups through invites", st.signups_rewarded],
    ["Active inviters", st.inviters],
    ["Rewards issued", st.rewards_issued],
    ["Rewards used (paid)", st.rewards_used],
    ["Rewards open", st.rewards_open],
    ["Last 24 hours", st.last_24h],
    ["Blocked signups", st.signups_rejected],
  ];
  const reasons = Object.entries(st.rejected_by_reason || {});
  return (
    <div className="intro-card" data-testid="adm-referral">
      <div className="intro-head">
        <div>
          <div className="intro-title">Referral program</div>
          <div className="intro-sub">A qualifying signup unlocks the {fmtUsd(st.price)} Starter intro (first month, then {fmtUsd(20)}/mo) for the inviter. It is used up only when Whop confirms that payment. Not limited by the intro slot cap; the intro switch below turns the whole program off.</div>
        </div>
        <span className={`intro-badge ${st.enabled ? "on" : "off"}`} data-testid="adm-referral-status">{st.enabled ? "On" : "Off"}</span>
      </div>
      <div className="retention-grid">
        {rows.map(([k, v]) => (
          <div className="intro-limit" key={k}><span>{k}</span><b data-testid={`adm-referral-${k.toLowerCase().replace(/[^a-z]+/g, "-")}`}>{fmtNum(v)}</b></div>
        ))}
      </div>
      {reasons.length > 0 && <div className="intro-sub">Blocked: {reasons.map(([r, n]) => `${r.replace(/_/g, " ")} ${n}`).join(", ")}</div>}
    </div>
  );
}

function RetentionCard() {
  const [st, setSt] = useState(null);
  const [form, setForm] = useState({ free: "", intro: "", starter: "", creator: "", grace_days: "" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const apply = (r) => {
    setSt(r);
    setForm({ free: String(r.free), intro: String(r.intro), starter: String(r.starter), creator: String(r.creator), grace_days: String(r.grace_days) });
  };
  useEffect(() => {
    api("retention").then(apply).catch(() => setErr("Could not load"));
  }, []);
  const save = async () => {
    setBusy(true); setErr("");
    const patch = {};
    for (const k of ["free", "intro", "starter", "creator", "grace_days"]) {
      const n = Number(form[k]);
      if (!Number.isFinite(n)) { setErr("Enter whole numbers of days"); setBusy(false); return; }
      patch[k] = n;
    }
    try { apply(await api("retention", { method: "POST", body: JSON.stringify(patch) })); }
    catch (e) { setErr("Could not save"); }
    finally { setBusy(false); }
  };
  if (!st) return <div className="intro-card" data-testid="adm-retention">{err || "Loading..."}</div>;
  const dirty = ["free", "intro", "starter", "creator", "grace_days"].some((k) => form[k] !== String(st[k]));
  const fields = [
    ["free", "Free"],
    ["intro", "Starter $12.99 intro"],
    ["starter", "Starter / Starter+"],
    ["creator", "Creator"],
    ["grace_days", "Grace after downgrade"],
  ];
  return (
    <div className="intro-card" data-testid="adm-retention">
      <div className="intro-head">
        <div>
          <div className="intro-title">Video retention</div>
          <div className="intro-sub">How many days a finished video stays on the server, counted from the day it was created. After a plan downgrade or expiry, nothing is deleted for the grace period (at least 3 days).</div>
        </div>
      </div>
      <div className="retention-grid">
        {fields.map(([k, label]) => (
          <label className="intro-limit" key={k}>
            <span>{label}</span>
            <input inputMode="numeric" value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value.replace(/[^0-9]/g, "").slice(0, 4) })} data-testid={`adm-retention-${k}`} />
            <span className="retention-unit">days</span>
          </label>
        ))}
      </div>
      <div className="intro-row">
        {dirty && <button className="intro-btn dark" disabled={busy} onClick={save} data-testid="adm-retention-save">Save</button>}
      </div>
      {err && <div className="intro-err">{err}</div>}
    </div>
  );
}

function FinanceTab({ fin, period }) {
  if (!fin) return <div className="loading">Loading...</div>;
  const delta = fin.prev_revenue == null ? null : fin.prev_revenue === 0 ? (fin.revenue > 0 ? "new" : null) : ((fin.revenue - fin.prev_revenue) / fin.prev_revenue) * 100;
  const cards = [
    { k: "Revenue", v: fmtUsd(fin.revenue), s: PERIODS.find((p) => p.id === period)?.label, d: delta },
    { k: "MRR (estimate)", v: fmtUsd(fin.mrr), s: `ARR ${fmtUsd(fin.arr, 0)}` },
    { k: "Subscriptions", v: fmtUsd(fin.subscription_revenue), s: "in period" },
    { k: "Credit top-ups", v: fmtUsd(fin.topup_revenue), s: "in period" },
    { k: "Active subscribers", v: fmtNum(fin.subscribers), s: `ARPPU ${fmtUsd(fin.arppu)}/mo` },
    { k: "All-time revenue", v: fmtUsd(fin.revenue_all_time), s: `${fmtNum(fin.paying_customers)} paying customers` },
  ];
  return (
    <>
      <ReferralCard />
      <IntroCard />
      <RetentionCard />
      <div className="fin-grid">
        {cards.map((c) => (
          <div className="fin-card" key={c.k} data-testid="adm-fin-card">
            <div className="fin-k">{c.k}</div>
            <div className="fin-v">{c.v}{c.d != null && <span className={`delta ${c.d === "new" || c.d >= 0 ? "up" : "down"}`}>{c.d === "new" ? "new" : `${c.d >= 0 ? "+" : ""}${c.d.toFixed(1)}%`}</span>}</div>
            <div className="fin-s">{c.s}</div>
          </div>
        ))}
      </div>
      <ProfitCard fin={fin} period={period} />
      <div className="fin-chart">
        <div className="sec-title">Revenue</div>
        <LineChart series={fin.series} previous={null} labels={fin.labels} period={period} step={fin.step} theme="light" money height={170} />
      </div>
      <div className="sec-title">Payments <span className="muted">{fin.payments_count}</span></div>
      {fin.payments.length === 0 ? (
        <Empty icon={<I.check width="24" height="24" />} title="That's it for now" text="No payments in this period. Whop subscriptions and credit top-ups appear here." />
      ) : (
        <div className="plist">
          {fin.payments.map((p) => (
            <div className="prow" key={p.id + p.created_at}>
              <div className={`pico ${p.kind}`}><I.wallet width="18" height="18" /></div>
              <div className="prow-main">
                <div className="prow-top"><span>{p.what}</span><b>{fmtUsd(p.amount_usd)}</b></div>
                <div className="prow-sub"><span>{p.who}</span><span>{fmtDateTime(p.created_at)}</span></div>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function Dashboard({ onLogout }) {
  const [tab, setTab] = useState("total");
  const [period, setPeriod] = useState("7");
  const [periodOpen, setPeriodOpen] = useState(false);
  const [section, setSection] = useState("base");
  const [ov, setOv] = useState(null);
  const [users, setUsers] = useState(null);
  const [fin, setFin] = useState(null);
  const [spin, setSpin] = useState(false);

  const handle = useCallback((e) => { if (e.auth) onLogout(true); }, [onLogout]);
  const load = useCallback(async () => {
    setSpin(true);
    try {
      const [o, u, f] = await Promise.all([api(`overview?period=${period}&tz=${TZ}`), api("users"), api(`finance?period=${period}&tz=${TZ}`)]);
      setOv(o); setUsers(u.users); setFin(f);
    } catch (e) { handle(e); } finally { setSpin(false); }
  }, [period, handle]);
  useEffect(() => { load(); }, [load]);
  // Keep Live fresh
  useEffect(() => {
    const id = setInterval(() => { api(`overview?period=${period}&tz=${TZ}`).then(setOv).catch(handle); }, 30000);
    return () => clearInterval(id);
  }, [period, handle]);

  useEffect(() => {
    if (!periodOpen) return;
    const close = () => setPeriodOpen(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [periodOpen]);

  const logout = async () => { try { await api("logout", { method: "POST" }); } catch (_) { /* ignore */ } CSRF = ""; onLogout(false); };

  const deltaOf = (m) => {
    if (!ov || period === "all" || m === "live") return null;
    const a = ov.periodNew[m] || 0;
    return a ? `+${fmtNum(a)}` : null;
  };

  return (
    <div className="app">
      <header className="top">
        <div className="topbar">
          <span className="brand">nind <span className="muted">admin</span></span>
          <div className="topbar-actions">
            <button className="icon-btn" onClick={load} aria-label="Refresh" data-testid="adm-refresh"><I.refresh width="18" height="18" className={spin ? "spin" : ""} /></button>
            <button className="icon-btn" onClick={logout} aria-label="Log out" data-testid="adm-logout"><I.out width="18" height="18" /></button>
          </div>
        </div>
        <div className="tabs" role="tablist" data-testid="adm-tabs">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={`tab ${tab === t.id ? "on" : ""}`} onClick={() => setTab(t.id)} data-testid={`adm-tab-${t.id}`}>
              <span className="tab-label">{t.label}</span>
              <span className="tab-value">
                {t.id === "live" && <span className="live-dot" aria-hidden="true"><i /></span>}
                {ov ? fmtNum(ov.totals[t.id]) : "–"}
                {deltaOf(t.id) && <span className="tab-delta">{deltaOf(t.id)}</span>}
              </span>
            </button>
          ))}
        </div>
        <div className="chart-wrap">
          <LineChart series={ov?.series[tab] || [0, 0, 0, 0, 0, 0, 0]} previous={ov?.previous[tab]} labels={ov?.labels} period={period} step={ov?.step} />
          <div className="chart-hint">
            <span>{TAB_HINT[tab]}</span>
            {ov?.previous[tab] && <span className="legend"><i className="dash" />previous period</span>}
          </div>
        </div>
        <div className="period-row">
          <div className="period">
            <button type="button" className="pill" onClick={(e) => { e.stopPropagation(); setPeriodOpen((o) => !o); }} aria-haspopup="menu" aria-expanded={periodOpen} data-testid="adm-period">
              <I.cal width="20" height="20" className="pink" />
              {PERIODS.find((p) => p.id === period)?.label}
            </button>
            {periodOpen && (
              <div className="period-menu" role="menu">
                {PERIODS.map((p) => (
                  <button key={p.id} role="menuitemradio" aria-checked={period === p.id} className={period === p.id ? "on" : ""} onClick={() => { setPeriod(p.id); setPeriodOpen(false); }} data-testid={`adm-period-${p.id}`}>{p.label}</button>
                ))}
              </div>
            )}
          </div>
        </div>
      </header>

      <main className="sheet">
        <div className="sheet-inner">
          <div className="seg" role="tablist">
            <button type="button" className={section === "base" ? "on" : ""} onClick={() => setSection("base")} data-testid="adm-seg-base">Base</button>
            <button type="button" className={section === "finance" ? "on" : ""} onClick={() => setSection("finance")} data-testid="adm-seg-finance">Finance</button>
          </div>
          {section === "base" ? <BaseTab users={users} /> : <FinanceTab fin={fin} period={period} />}
        </div>
      </main>
    </div>
  );
}

function App() {
  const [state, setState] = useState("checking");
  const check = useCallback(async () => {
    try { const r = await api("me"); CSRF = r.csrf; setState("in"); } catch (_) { setState("out"); }
  }, []);
  useEffect(() => { check(); }, [check]);
  if (state === "checking") return <div className="boot" />;
  if (state === "out") return <Login onDone={() => setState("in")} />;
  return <Dashboard onLogout={() => { CSRF = ""; setState("out"); }} />;
}

createRoot(document.getElementById("root")).render(<StrictMode><App /></StrictMode>);
