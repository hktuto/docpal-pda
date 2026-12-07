// Reel-label identity for duplicate-scan guards (2026-12 KOA fix) — the
// client mirror of apps/backend/src/db/reelIdentity.ts. A physical label's
// unique identity is part_no + lot_no + serial_no + qty; four equal fields =
// the SAME label even when the raw scan strings differ (QR vs Code128,
// whitespace/prefix noise). NULL when incomplete → callers fall back to the
// legacy whole-raw comparison.

import { normalizePartNo } from "./text";

export interface ReelIdentityInput {
  partNo?: string | null;
  lotCode?: string | null;
  serialNo?: string | null;
  qty?: number | null;
}

/** Composite identity string `part|LOT|SERIAL|qty`, or NULL when incomplete.
 *  Must stay byte-compatible with the backend builder — the queued rows post
 *  the scanned fields and the backend recomputes the identity for storage. */
export function buildReelIdentity(input: ReelIdentityInput): string | null {
  const part = input.partNo?.trim() ? normalizePartNo(input.partNo) : "";
  const lot = (input.lotCode ?? "").trim();
  const serial = (input.serialNo ?? "").trim();
  const qty = input.qty;
  if (!part || !lot || !serial || qty == null || !Number.isInteger(qty) || qty <= 0) return null;
  return `${part}|${lot.toUpperCase()}|${serial.toUpperCase()}|${qty}`;
}
