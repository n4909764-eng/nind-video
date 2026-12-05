// Referral link capture. A ?ref=CODE in the URL is kept for 30 days (localStorage + first-party cookie, so the
// server also sees it after the Google redirect) and sent at signup. A random per-browser device id helps the
// server spot a person inviting themselves. Nothing here is a secret.
const REF_KEY = "nind_ref";
const DEV_KEY = "nind_device";
const DAY = 86400000;
const REF_DAYS = 30;
const CODE_RE = /^[A-Za-z0-9]{6,12}$/;

const secure = () => (typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "");
const setCookie = (name, value, days) => {
  try { document.cookie = `${name}=${encodeURIComponent(value)}; Max-Age=${Math.round(days * 86400)}; Path=/; SameSite=Lax${secure()}`; } catch (_) { /* ignore */ }
};
const clearCookie = (name) => {
  try { document.cookie = `${name}=; Max-Age=0; Path=/; SameSite=Lax${secure()}`; } catch (_) { /* ignore */ }
};

export function getDeviceId() {
  let id = "";
  try { id = localStorage.getItem(DEV_KEY) || ""; } catch (_) { /* ignore */ }
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
    const bytes = new Uint8Array(18);
    (window.crypto || window.msCrypto).getRandomValues(bytes);
    id = Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 32);
    try { localStorage.setItem(DEV_KEY, id); } catch (_) { /* ignore */ }
  }
  setCookie("nind_dev", id, 365);
  return id;
}

/** Stored invite code if still within 30 days, else "". */
export function getStoredRef() {
  try {
    const raw = JSON.parse(localStorage.getItem(REF_KEY) || "null");
    if (raw && CODE_RE.test(raw.code || "") && Date.now() - (raw.ts || 0) < REF_DAYS * DAY) return String(raw.code).toUpperCase();
    if (raw) { localStorage.removeItem(REF_KEY); clearCookie("nind_ref"); }
  } catch (_) { /* ignore */ }
  return "";
}

/** Call once at app start. */
export function captureReferral() {
  if (typeof window === "undefined") return;
  try {
    const code = new URLSearchParams(window.location.search).get("ref");
    if (code && CODE_RE.test(code)) {
      const up = code.toUpperCase();
      localStorage.setItem(REF_KEY, JSON.stringify({ code: up, ts: Date.now() }));
      setCookie("nind_ref", up, REF_DAYS);
    }
  } catch (_) { /* ignore */ }
  getDeviceId();
}

/** Fields to add to the sign-up request. */
export function referralPayload() {
  const out = { device: getDeviceId() };
  const ref = getStoredRef();
  if (ref) out.ref = ref;
  return out;
}
