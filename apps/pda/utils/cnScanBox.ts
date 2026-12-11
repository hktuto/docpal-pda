import type { CnScanTaskItem } from "~/services/types";
import { listCnBoxes } from "./cnBoxQr";

// CN receiving box scan (收貨掃描「掃箱」, 2026-12-11 owner request): one
// carton QR credits EVERY still-open line of that box at once, each at its
// remaining qty (lineQty − scanQty, capped; fully-scanned/flagged lines are
// skipped). The takes ride the backend aggregate endpoint's box-scan mode —
// one event, one clientScanId, per-line derived scan_status server-side.
// Display grouping reuses listCnBoxes so the numbering matches the printed
// carton QRs (same rule as resolveCnBox / the CN put-away box picker).

/** One tappable/box-QR-targetable box of the scan task. */
export interface CnScanBoxEntry {
  invoiceNo: string;
  ctnNo: string;
  boxSeq: number;
  totalBoxes: number;
  lines: CnScanTaskItem[];
  /** One take per still-open line with a known remaining qty (line_qty known
   *  and > 0 left). Lines with a NULL line_qty can't derive a remaining qty,
   *  so they are NOT box-creditable (the operator scans their labels or uses
   *  manual entry) — counted in unknownQtyCount instead. */
  takes: { itemId: string; qty: number }[];
  /** Sum of the takes: the pieces this box would credit right now. */
  takeQty: number;
  /** Open lines with an unknown (NULL) line qty — not box-creditable. */
  unknownQtyCount: number;
  /** Lines already fully scanned or flagged (skipped by a box credit). */
  doneCount: number;
}

/** Remaining open qty of one line, or null when it can't be derived. */
export function cnScanLineRemaining(item: CnScanTaskItem): number | null {
  if (item.scanStatus !== null) return 0; // scanned/flagged lines take nothing
  if (item.lineQty == null) return null;
  return Math.max(0, item.lineQty - (item.scanQty ?? 0));
}

function toEntry(
  raw: { invoiceNo: string; ctnNo: string; boxSeq: number; totalBoxes: number; lines: CnScanTaskItem[] }
): CnScanBoxEntry {
  const takes: { itemId: string; qty: number }[] = [];
  let takeQty = 0;
  let unknownQtyCount = 0;
  let doneCount = 0;
  for (const line of raw.lines) {
    const remaining = cnScanLineRemaining(line);
    if (remaining === null) {
      unknownQtyCount += 1;
      continue;
    }
    if (remaining <= 0) {
      doneCount += 1;
      continue;
    }
    takes.push({ itemId: line.id, qty: remaining });
    takeQty += remaining;
  }
  return { ...raw, takes, takeQty, unknownQtyCount, doneCount };
}

/** Every box of the task in QR-numbering order, with the takes a box credit
 *  would send right now (recomputed live — after a partial scan the same box
 *  keeps only the still-open remainder). Lines without an invoice no or a
 *  numeric ctn are not box-targetable and are not listed. */
export function buildCnScanBoxEntries(items: readonly CnScanTaskItem[]): CnScanBoxEntry[] {
  return listCnBoxes(items).map(toEntry);
}

/** The entry a parsed carton QR resolves to, or null when the box isn't in
 *  this task (the caller reports wrong_order / not-found separately). */
export function findCnScanBoxEntry(
  entries: readonly CnScanBoxEntry[],
  invoiceNo: string,
  ctnNo: string
): CnScanBoxEntry | null {
  return (
    entries.find((e) => e.invoiceNo === invoiceNo && e.ctnNo === ctnNo) ?? null
  );
}
