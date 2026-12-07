// Reel-label identity for duplicate-scan guards (2026-12 KOA fix) — the
// client mirror of apps/backend/src/db/reelIdentity.ts. A physical label's
// unique identity is part_no + lot_no + serial_no + qty; four equal fields =
// the SAME label even when the raw scan strings differ (QR vs Code128,
// whitespace/prefix noise). NULL when incomplete → callers fall back to the
// legacy whole-raw comparison.
//
// Lot-component fallback (2026-12, ad-hoc put-away KOA duplicate leak):
// when the template decodes NO lot code, the label's date code stands in as
// the lot component — on KOA (and similar brands) the raw segment that looks
// like a lot IS the date code, so two QR variants of one KOA label decode
// identical part/qty/dateCode/serial and no lotCode; without the fallback
// they would miss the identity guard entirely (KOA identity ≠ four clean
// fields → NULL → raw fallback). Brands that decode a real lot code are
// unchanged; anything still missing after the fallback → NULL.

import { normalizePartNo } from "./text";

export interface ReelIdentityInput {
  partNo?: string | null;
  lotCode?: string | null;
  /** Fallback lot component (see header): used only when lotCode is empty. */
  dateCode?: string | null;
  serialNo?: string | null;
  qty?: number | null;
}

/** Composite identity string `part|LOT|SERIAL|qty`, or NULL when incomplete.
 *  Must stay byte-compatible with the backend builder — the queued rows post
 *  the scanned fields and the backend recomputes the identity for storage. */
export function buildReelIdentity(input: ReelIdentityInput): string | null {
  const part = input.partNo?.trim() ? normalizePartNo(input.partNo) : "";
  const lot = (input.lotCode ?? "").trim() || (input.dateCode ?? "").trim();
  const serial = (input.serialNo ?? "").trim();
  const qty = input.qty;
  if (!part || !lot || !serial || qty == null || !Number.isInteger(qty) || qty <= 0) return null;
  return `${part}|${lot.toUpperCase()}|${serial.toUpperCase()}|${qty}`;
}
