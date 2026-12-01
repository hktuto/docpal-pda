// CN receiving scan (收貨掃描) shared part-key normalization. Scan matching
// itself moved server-side (POST /receiving-cn/scan-tasks/:id/scan-aggregate,
// spec 2026-11-04-cn-receiving-scan-grouping); the client keeps only this
// normalization for the display group key (utils/cnScanGroups.ts).

import { normalizePartNo } from "./text";
import type { CnScanTaskDetail } from "~/services/types";

/** Null-safe normalizePartNo — "AB 123" === "ab123", "AMP(640385-8)" ===
 *  "640385-8" (TE labels carry the bare PN, master keys may be wrapped). */
export function normalizePartKey(value: string | null | undefined): string {
  return value == null ? "" : normalizePartNo(value);
}

/** A late response must never replace newer shared order progress. */
export function shouldApplyCnScanDetail(currentRevision: number | null, nextRevision: number): boolean {
  return currentRevision === null || nextRevision >= currentRevision;
}

/** Active scan events double as reconciliation receipts after an uncertain
 *  network/5xx outcome. Tombstones are intentionally absent from detail. */
export function cnDetailHasRequest(detail: CnScanTaskDetail, clientScanId: string): boolean {
  return detail.scanEvents.some((event) => event.clientScanId === clientScanId);
}
