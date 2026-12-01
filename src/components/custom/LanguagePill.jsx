import { useEffect, useRef, useState } from "react";
import { setAppLanguage, useAppLanguage, SUPPORTED_LANGS } from "@/utils/translations";

// Footer language picker (t126): a small rounded pill showing the current language; the menu opens upward.
// Uses the same setting as Account > Language (localStorage "slind_language" + "slind_language_changed" event),
// so every page and the signed-in settings follow the choice at once.
export const LANG_NATIVE = { en: "English", fr: "Français", de: "Deutsch", pt: "Português", es: "Español", ru: "Русский" };

const GlobeIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z" />
  </svg>
);
const Chevron = ({ open }) => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: open ? "rotate(180deg)" : "none", transition: "transform .18s ease" }}>
    <path d="M6 15l6-6 6 6" />
  </svg>
);

export default function LanguagePill({ className = "", align = "right" }) {
  const { lang, t } = useAppLanguage();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const current = SUPPORTED_LANGS.includes(lang) ? lang : "en";

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const choose = (code) => {
    setOpen(false);
    if (code === current) return;
    // A signed-in user's cached profile may carry its own language: keep it in step so pages that prefer it agree.
    try {
      const raw = localStorage.getItem("slind_user");
      if (raw) {
        const u = JSON.parse(raw);
        if (u && typeof u === "object" && u.language) { u.language = code; localStorage.setItem("slind_user", JSON.stringify(u)); }
      }
    } catch (_) { /* ignore */ }
    setAppLanguage(code);
    try { document.documentElement.lang = code; } catch (_) { /* ignore */ }
  };

  return (
    <div className={`lang-pill-wrap ${className}`} ref={ref} data-testid="lang-pill">
      <button
        type="button"
        className={`lang-pill ${open ? "open" : ""}`}
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${t("langPillAria")}: ${LANG_NATIVE[current]}`}
        data-testid="lang-pill-btn"
      >
        <GlobeIcon />
        <span className="lang-pill-label">{LANG_NATIVE[current]}</span>
        <Chevron open={open} />
      </button>
      {open && (
        <ul className={`lang-pill-menu align-${align}`} role="listbox" aria-label={t("langPillAria")} data-testid="lang-pill-menu">
          {SUPPORTED_LANGS.map((code) => (
            <li key={code}>
              <button
                type="button"
                role="option"
                aria-selected={code === current}
                lang={code}
                className={`lang-pill-option ${code === current ? "active" : ""}`}
                onClick={() => choose(code)}
                data-testid={`lang-pill-option-${code}`}
              >
                <span>{LANG_NATIVE[code]}</span>
                {code === current && (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
