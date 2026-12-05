// Sessions live in an HttpOnly cookie set by the server (/api/auth/verify-code, Google sign-in).
// JavaScript never sees the token, so an injected script can't steal it. The server never trusts user ids
// from the client. Older builds kept the token in localStorage: it is moved into the cookie once, then deleted.
import axios from "axios";

const LEGACY_KEY = "slind_session_token";

/** Kept for compatibility: the browser no longer holds a readable token. */
export const getSessionToken = () => "";

/** Kept for compatibility: tokens are no longer stored client-side (any stale copy is removed). */
export const setSessionToken = () => {
  try { localStorage.removeItem(LEGACY_KEY); } catch (_) { /* ignore */ }
};

export const clearSession = () => {
  try {
    localStorage.removeItem(LEGACY_KEY);
    localStorage.removeItem("slind_user");
  } catch (_) { /* ignore */ }
};

const isApi = (url) => {
  if (!url) return false;
  const u = String(url);
  if (u.startsWith("/api")) return true;
  try { const p = new URL(u, window.location.origin); return p.origin === window.location.origin && p.pathname.startsWith("/api"); } catch (_) { return false; }
};

let redirecting = false;
const onAuthRequired = () => {
  // signed-in state in the browser but the server has no session (expired / signed out elsewhere)
  if (redirecting || !localStorage.getItem("slind_user")) return;
  redirecting = true;
  clearSession();
  if (!window.location.pathname.startsWith("/auth")) window.location.assign("/auth");
};

/** Server-side logout: revokes the session and clears the cookie. */
export const logoutServer = (all = false) =>
  fetch(all ? "/api/auth/logout-all" : "/api/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});

let migration = null;

export function installSessionInterceptors() {
  const origFetch = window.fetch.bind(window);
  // one-time move of a legacy localStorage token into the HttpOnly cookie; API calls wait for it
  let legacy = "";
  try { legacy = localStorage.getItem(LEGACY_KEY) || ""; } catch (_) { /* ignore */ }
  if (legacy) {
    migration = origFetch("/api/auth/migrate", {
      method: "POST",
      credentials: "same-origin",
      headers: { Authorization: `Bearer ${legacy}` },
    })
      .catch(() => null)
      .finally(() => {
        try { localStorage.removeItem(LEGACY_KEY); } catch (_) { /* ignore */ }
        migration = null;
      });
  }

  axios.interceptors.request.use(async (config) => {
    if (migration && isApi(config.url)) await migration;
    if (isApi(config.url)) config.withCredentials = true;
    return config;
  });
  axios.interceptors.response.use(
    (r) => r,
    (err) => {
      if (err?.response?.status === 401 && err?.response?.data?.error === "auth_required") onAuthRequired();
      return Promise.reject(err);
    }
  );
  window.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url;
    if (migration && isApi(url)) await migration;
    return origFetch(input, init);
  };
}
