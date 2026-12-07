/** Table-cell display formatting shared by the CRUD and shelf-box views. */
import { formatDate } from "./datePreferences";

export function formatShelf(code: string | null | undefined, displayName?: string | null): string {
  return displayName || code || "";
}

/** Compact allocation qty for the tooltip summary line — 30000 → "30K", 1500 → "1.5K", 500 → "500".
 *  Up to 3 decimals, trailing zeros stripped — mirrors the PDA's
 *  formatCompactQty (apps/pda/utils/formatNumber.ts). Was toFixed(1), which
 *  rounded allocations away (1234 → "1.2K") while the PDA showed the exact
 *  value (2026-12 admin receiving/picking detail precision report). */
export function formatCompactQty(qty: number): string {
  const trim = (n: number): string => n.toFixed(3).replace(/\.?0+$/, "");
  if (qty >= 1_000_000) return `${trim(qty / 1_000_000)}M`;
  if (qty >= 1_000) return `${trim(qty / 1_000)}K`;
  return String(qty);
}

export function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.length > 0 ? value.join(", ") : "—";
  if (typeof value === "object") return JSON.stringify(value);
  if (
    (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) ||
    (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value))
  ) {
    return formatDate(value);
  }
  return String(value);
}
