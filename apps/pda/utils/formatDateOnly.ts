// Date-only rendering helpers (BUG: delivery_date is a date-only field the
// backend now returns as a plain "YYYY-MM-DD" string; rendering it through
// new Date(...) + toLocaleDateString() shifts the day for non-+0800 devices
// and used to disagree with the admin console — always format the string
// parts directly, never convert through a Date instant).

/** "YYYY-MM-DD" → "d/M/yyyy" (e.g. "2026-12-08" → "8/12/2026"). Parts-based,
 *  so the calendar day is TZ-independent. Returns "" for anything else. */
export function formatDateOnly(value: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? "");
  if (!m) return "";
  return `${Number(m[3])}/${Number(m[2])}/${m[1]}`;
}
