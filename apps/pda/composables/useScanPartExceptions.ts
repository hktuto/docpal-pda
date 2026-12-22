import type { ScanPartException } from '~/services/types';
import type { WarehouseService } from '~/services/warehouse';
import { normalizePartNo } from '~/utils/text';

// Scan part-exception cache (GET /scan-part-exceptions, owner decision
// 2026-12-22): manual "source key → target wcl_item_no" mappings maintained
// on the admin console. The picking scan consults this cache client-side
// BEFORE comparing scanned keys against the allocation's part keys — the
// table is tiny and pure manual CRUD, so the memoized-promise decode-cache
// pattern (useLabelScan.getCachedSupplierQrTemplates) applies. Same failure
// rule: a rejected promise must not stay memoized (one network blip would
// otherwise kill every later translation for the whole app session).
// No use_count here — the backend scan endpoints (ad-hoc put-away, receiving)
// count their own in-tx; picking commits carry the translation result and the
// server-side flows that own the table count those paths.

let cache: ScanPartException[] | null = null;
let cachePromise: Promise<ScanPartException[]> | null = null;

export async function getCachedScanPartExceptions(
  warehouse: WarehouseService
): Promise<ScanPartException[]> {
  if (cache) return cache;
  if (!cachePromise) {
    cachePromise = warehouse
      .getScanPartExceptions()
      .then((rows) => {
        cache = rows;
        return rows;
      })
      .catch((err) => {
        cachePromise = null;
        throw err;
      });
  }
  return cachePromise;
}

/** Test/visibility helper — drop the memoized cache (next read refetches). */
export function resetScanPartExceptionCache(): void {
  cache = null;
  cachePromise = null;
}

/**
 * Effective part identity for MATCHING (wcl key first, part_no key after —
 * same order as the backend helper resolveScanException): the first
 * exception hit's target wcl key replaces the scan's wcl key; part_no stays
 * as the secondary union key (filterScannedPartMatches falls back to the
 * union when the rewritten wcl matches nothing, so an exception can only
 * WIDEN matching, never narrow it below today's behavior). No hit / cache
 * fetch failure → the identity passes through unchanged (the backend 409s
 * are the net).
 */
export async function translateScanIdentity(
  warehouse: WarehouseService,
  scanned: { partNo?: string | null; wclItemNo?: string | null }
): Promise<{ partNo: string; wclItemNo: string | null }> {
  const partNo = String(scanned.partNo ?? '');
  const wcl = scanned.wclItemNo ?? null;
  let exceptions: ScanPartException[];
  try {
    exceptions = await getCachedScanPartExceptions(warehouse);
  } catch {
    return { partNo, wclItemNo: wcl };
  }
  if (exceptions.length === 0) return { partNo, wclItemNo: wcl };
  const bySource = new Map(exceptions.map((e) => [e.sourceKey, e]));
  for (const key of [wcl, partNo]) {
    if (!key) continue;
    const hit = bySource.get(normalizePartNo(key));
    if (hit) {
      const target = normalizePartNo(hit.targetKey);
      if (target) return { partNo, wclItemNo: target };
    }
  }
  return { partNo, wclItemNo: wcl };
}

/**
 * Translate scanned part keys through the exception cache (wcl key first,
 * part_no key after — same order as the backend helper
 * resolveScanException). Returns the scanned keys with every exception hit's
 * target wcl key PREPENDED, so the caller's existing wcl-preference compare
 * (allocation part keys) sees the canonical identity first; the original
 * keys stay in the set — a scan whose exception also matches directly must
 * still match. No exception hit → the keys pass through unchanged.
 */
export async function translateScanKeys(
  warehouse: WarehouseService,
  keys: string[]
): Promise<string[]> {
  if (keys.length === 0) return keys;
  let exceptions: ScanPartException[];
  try {
    exceptions = await getCachedScanPartExceptions(warehouse);
  } catch {
    // Cache fetch failure must not break the scan — the original keys still
    // match everything they matched before (the backend 409s are the net).
    return keys;
  }
  if (exceptions.length === 0) return keys;
  const bySource = new Map(exceptions.map((e) => [e.sourceKey, e]));
  const translated: string[] = [];
  for (const key of keys) {
    const hit = bySource.get(normalizePartNo(key));
    if (hit) {
      const target = normalizePartNo(hit.targetKey);
      if (target && !translated.includes(target)) translated.push(target);
    }
    if (!translated.includes(key)) translated.push(key);
  }
  return translated;
}
