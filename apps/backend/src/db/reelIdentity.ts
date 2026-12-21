// Reel-label identity for duplicate-scan guards (2026-12 KOA fix):
// a physical label's unique identity is part_no + lot_no + serial_no + qty —
// four equal fields = the SAME label, whatever the raw scan string looks like
// (KOA reels scan differently via QR vs Code128; whitespace/prefix noise and
// date-code format differences must not defeat the duplicate guard).
//
// When any component is missing (templates without a serial group, carton
// scans, manual entry, legacy clients) the builder returns NULL and callers
// fall back to their legacy whole-raw-string comparison — other brands'
// behavior stays unchanged, and old rows (NULL identity) keep working.
//
// Lot-component fallback (2026-12, ad-hoc put-away KOA duplicate leak): when
// the template decodes NO lot code, the label's date code stands in as the
// lot component — on KOA (and similar brands) the raw segment that looks like
// a lot IS the date code, so two QR variants of one KOA label decode
// identical part/qty/dateCode/serial and no lotCode; without the fallback
// they would miss the identity guard entirely (KOA identity ≠ four clean
// fields → NULL → raw fallback). Brands that decode a real lot code are
// unchanged; anything still missing after the fallback → NULL.

import { normalizePartNo } from "../decode/codecs.js";

export interface ReelIdentityInput {
  partNo?: string | null;
  lotCode?: string | null;
  /** Fallback lot component (see header): used only when lotCode is empty. */
  dateCode?: string | null;
  serialNo?: string | null;
  qty?: number | null;
}

/** Composite identity string `part|LOT|SERIAL|qty`, or NULL when incomplete.
 *  partNo runs through normalizePartNo (whitespace/case-insensitive, TE
 *  AMP-wrapper aware); lot/serial compare case-insensitively (trim +
 *  uppercase) so cross-symbology scans of one label agree; qty is the label's
 *  own qty — a different qty is a different identity (owner decision
 *  2026-12), never blocked as a duplicate. */
export function buildReelIdentity(input: ReelIdentityInput): string | null {
  const part = input.partNo?.trim() ? normalizePartNo(input.partNo) : "";
  const lot = (input.lotCode ?? "").trim() || (input.dateCode ?? "").trim();
  const serial = (input.serialNo ?? "").trim();
  const qty = input.qty;
  if (!part || !lot || !serial || qty == null || !Number.isInteger(qty) || qty <= 0) return null;
  return `${part}|${lot.toUpperCase()}|${serial.toUpperCase()}|${qty}`;
}

export interface ProductReelIdentityInput {
  partNo?: string | null;
  /** Empty lot is allowed — it becomes the empty middle segment (owner
   *  2026-12-21: lot 空用空段 sentinel; no dateCode stand-in here — the
   *  product reel's identity is the physical serial, not the label chunk). */
  lotCode?: string | null;
  serialNo?: string | null;
}

/** Composite PRODUCT-reel identity `part|LOT|SERIAL` (owner 2026-12-21,
 *  KOA 三段規矩): part + lot + serial — a serial alone is not unique across
 *  the order, so the pair needs all three. Lot may be empty (empty segment
 *  sentinel). NULL when the part or the serial is missing — applies without
 *  a full identity skip the dedup (legacy behavior, 冇 serial 放行). */
export function buildProductReelIdentity(input: ProductReelIdentityInput): string | null {
  const part = input.partNo?.trim() ? normalizePartNo(input.partNo) : "";
  const lot = (input.lotCode ?? "").trim().toUpperCase();
  const serial = (input.serialNo ?? "").trim().toUpperCase();
  if (!part || !serial) return null;
  return `${part}|${lot}|${serial}`;
}
