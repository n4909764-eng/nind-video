const DAY_MS = 86400000;

export function daysUntil(deletesAt) {
  const tms = Date.parse(deletesAt);
  if (!Number.isFinite(tms)) return null;
  if (tms <= Date.now()) return 0;
  const start = new Date();
  const end = new Date(tms);
  const a = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const b = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
  return Math.max(0, Math.round((b - a) / DAY_MS));
}

function ruPluralKey(n) {
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod10 === 1 && mod100 !== 11) return "deletesInDaysOne";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "deletesInDaysFew";
  return "deletesInDaysMany";
}

/** Red deletion notice: 'Will be deleted in 5 days' / 'Deletes tomorrow' / 'Deletes today'. */
export function deletionNotice(deletesAt, t, lang = "en") {
  const days = daysUntil(deletesAt);
  if (days == null) return "";
  if (days <= 0) return t("deletesToday");
  if (days === 1) return t("deletesTomorrow");
  const key = lang === "ru" ? ruPluralKey(days) : "deletesInDays";
  return t(key, { n: days });
}
