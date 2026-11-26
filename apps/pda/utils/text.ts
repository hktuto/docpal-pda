export function rawCode(value: unknown): string | null {
  if (value == null) return null;
  const s = String(value).trim();
  return s || null;
}

/**
 * Part-number comparison key: uppercase with ALL whitespace stripped. QR
 * labels print part numbers without the spaces the parts master carries
 * (`SR732ERTTDR200F` vs `SR732ERTTD R200F`) — mirrors normalizePartNo in
 * apps/backend/src/decode/codecs.ts. TE Connectivity parts are stored wrapped
 * as `AMP(<pn>)` (legacy `TE-AMP(<pn>)`) while labels carry the bare PN, so
 * the wrapper is unwrapped here (`AMP(640385-8)` -> `640385-8`).
 */
export function normalizePartNo(value: string): string {
  const collapsed = value.toUpperCase().replace(/\s+/g, "");
  const wrapped = /^(?:TE-)?AMP\((.+)\)$/.exec(collapsed);
  return wrapped ? wrapped[1] : collapsed;
}

/** Normalized part identities carried by an order-level scan-record row —
 *  the bare part no AND the wcl item no when both decoded (they can normalize
 *  differently, e.g. `SG73P2ATTD4701F` vs `KOA*SG73P2ATTD4701F`); the row
 *  matches a picking item under ANY of them. */
export function reelRecordPartKeys(r: {
  partNo?: string | null;
  scannedPartNo?: string | null;
  scannedWclItemNo?: string | null;
}): string[] {
  return [
    ...new Set(
      [r.partNo, r.scannedPartNo, r.scannedWclItemNo]
        .filter((k): k is string => !!k?.trim())
        .map((k) => normalizePartNo(k))
    ),
  ];
}

export interface ScannedPartKeys {
  partNo?: string | null;
  wclItemNo?: string | null;
}

/**
 * Filter candidate items by scanned part keys with WCL-item-no preference:
 * when the scan carries a wclItemNo (a template group, or the brand-prefix
 * derivation for single-brand profiles like ABLIC — done server-side in the
 * decode authority, POST /scan/decode) and
 * at least one item matches it, only those items match (parts.part_no is NOT
 * unique — the same MPN can appear under several WCL item numbers, so the
 * bare partNo alone cannot disambiguate). With no wcl match the fallback is
 * today's union: any item whose part_no / wcl_item_no equals either scanned
 * key. Mirrors the receiving scan match in apps/backend/src/db/receiving.ts.
 */
export function filterScannedPartMatches<T>(
  items: T[],
  itemKeys: (item: T) => (string | null | undefined)[],
  scanned: ScannedPartKeys
): T[] {
  const keysOf = (item: T): string[] =>
    itemKeys(item)
      .filter((v): v is string => !!v)
      .map((v) => normalizePartNo(v));
  const wcl = scanned.wclItemNo ? normalizePartNo(scanned.wclItemNo) : null;
  if (wcl) {
    const byWcl = items.filter((item) => keysOf(item).includes(wcl));
    if (byWcl.length) return byWcl;
  }
  const scannedKeys = [scanned.partNo, scanned.wclItemNo]
    .filter((v): v is string => !!v)
    .map((v) => normalizePartNo(v));
  if (scannedKeys.length === 0) return [];
  return items.filter((item) => keysOf(item).some((k) => scannedKeys.includes(k)));
}
