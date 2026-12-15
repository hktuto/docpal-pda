// Labeling stage helpers (spec
// docs/superpowers/specs/2026-10-28-picking-labeling-step-design.md).

import { ApiError } from "~/services/apiClient";
import { I18nError } from "~/composables/i18nError";
import { normalizePartNo } from "~/utils/text";
import type { WarehouseService } from "~/services/warehouse";
import type {
  FinishLabelPrintingResult,
  LabelingApplyEntry,
} from "~/services/types";

/** Where the operator goes after picking finish (once the label-print prompt
 *  closes, when it opens): the label-printing detail when the order entered
 *  the printing stage (spec 2026-11-02 — printing wins over labeling), then
 *  the labeling detail, else back to the picking order list (the /pack jump
 *  was removed — the operator heads back to the list instead, pack happens
 *  at the pack bench). */
export function resolvePickingFinishRoute(input: {
  /** Optional — callers/tests predating the printing stage omit it. */
  labelPrintingPending?: boolean;
  labelingPending: boolean;
  verifyEnabled: boolean;
  orderId: string;
}): string | null {
  if (input.labelPrintingPending) return `/label-printing/${input.orderId}`;
  if (input.labelingPending) return `/labeling/${input.orderId}`;
  return "/picking";
}

/** True when the error is the backend's 409 labeling_not_pending (the stage
 *  was already cleared — by this operator earlier or by someone else). The
 *  backend reports domain errors as plain-text snake_case bodies (I18nError);
 *  an ApiError with the code in its body/message is accepted too. */
export function isLabelingNotPending(e: unknown): boolean {
  if (e instanceof I18nError) return e.code === "labeling_not_pending";
  if (e instanceof ApiError) {
    return (
      e.status === 409 &&
      (e.body?.error === "labeling_not_pending" ||
        e.body?.message === "labeling_not_pending" ||
        e.message === "labeling_not_pending")
    );
  }
  return false;
}

/** Mark labeling done; "already-done" when the stage was already cleared.
 *  The result's labelCheckPending tells the caller whether the order moved
 *  on to the standalone label-check queue (檢查, spec 2026-12-01 — the
 *  label-check step is on and the order has printed inner labels). */
export async function finishLabelingOrAlreadyDone(
  warehouse: Pick<WarehouseService, "finishLabeling">,
  orderId: string
): Promise<{ outcome: "finished" | "already-done"; labelCheckPending?: boolean }> {
  try {
    const result = await warehouse.finishLabeling(orderId);
    return { outcome: "finished", labelCheckPending: result.labelCheckPending };
  } catch (e) {
    if (isLabelingNotPending(e)) return { outcome: "already-done" };
    throw e;
  }
}

/** True when the error is the backend's 409 label_printing_not_pending (the
 *  stage was already cleared — by this operator earlier or by someone else),
 *  same convention as isLabelingNotPending. */
function isLabelPrintingNotPending(e: unknown): boolean {
  if (e instanceof I18nError) return e.code === "label_printing_not_pending";
  if (e instanceof ApiError) {
    return (
      e.status === 409 &&
      (e.body?.error === "label_printing_not_pending" ||
        e.body?.message === "label_printing_not_pending" ||
        e.message === "label_printing_not_pending")
    );
  }
  return false;
}

/** Mark label printing done; "already-done" when the stage was already
 *  cleared. The result's labelingPending tells the caller whether the order
 *  moved on to the labeling queue (false on the already-done path). */
export async function finishLabelPrintingOrAlreadyDone(
  warehouse: Pick<WarehouseService, "finishLabelPrinting">,
  orderId: string
): Promise<{ outcome: "finished" | "already-done"; result: FinishLabelPrintingResult | null }> {
  try {
    const result = await warehouse.finishLabelPrinting(orderId);
    return { outcome: "finished", result };
  } catch (e) {
    if (isLabelPrintingNotPending(e)) return { outcome: "already-done", result: null };
    throw e;
  }
}

// — Inline apply mode (spec 2026-11-28-labeling-apply-verify) —

/** Inline verify scan (owner decision 2026-12-17 — explicit verify step):
 *  error shapes meaning "this raw is NOT a printed label of this order" — a
 *  plain-text 409 label_not_printed, or a template parse failure
 *  (label_unparsable). The scan falls through to the product path. */
export function isInlineVerifyNotALabel(e: unknown): boolean {
  if (e instanceof I18nError) return e.code === "label_not_printed";
  if (e instanceof ApiError) {
    if (e.status !== 409) return false;
    const code = (e.body?.error ?? e.body?.message ?? e.message) as string | undefined;
    return code === "label_not_printed" || code === "label_unparsable";
  }
  return false;
}

/** Inline verify scan: the raw matched a printed label that was already
 *  verified (re-scan of a done label) — toast, don't print. */
export function isInlineVerifyAlreadyApplied(e: unknown): boolean {
  if (e instanceof I18nError) return e.code === "label_already_applied";
  if (e instanceof ApiError) {
    if (e.status !== 409) return false;
    const code = (e.body?.error ?? e.body?.message ?? e.message) as string | undefined;
    return code === "label_already_applied";
  }
  return false;
}

/** One row of the inline label-printing list: progress per package.
 *  Owner decision 2026-12-17 — the inline loop is EXPLICITLY four steps
 *  (scan reel → print → paste → scan the pasted label to verify): printing
 *  no longer auto-applies+verifies, so rows carry a printed-vs-verified
 *  split (未印 → 已印未驗證 → 已驗證). */
export interface InlinePackageRow {
  packageId: string;
  partNo: string;
  /** Printed pieces per label (apply-entry MOQ when prints exist). */
  qtyPerLabel: number;
  /** Expected label count: 1 before any print; after prints,
   *  ceil(package qty / per-label qty) floored at the printed count
   *  (MOQ/MPQ chunking prints several labels per package). */
  total: number;
  /** Printed labels so far. */
  printed: number;
  /** Verify-scanned labels so far. */
  verified: number;
  /** Normalized candidate part identities of the package (item part_no,
   *  wcl item no + the package's pick-time scanned identity) — the scan-time
   *  match compares the decoded scan key against these (owner 2026-12-16:
   *  scan-to-part matching instead of blind FIFO printing). */
  partKeys: string[];
}

/** Order-item package projection feeding buildInlinePackages. */
export interface InlinePackageSource {
  id: string;
  qty: number;
  partNo: string;
  /** Optional extra part identities feeding the scan-time match — the item's
   *  wcl item no and the package's pick-time scanned identity. */
  wclItemNo?: string | null;
  scannedPartNo?: string | null;
  scannedWclItemNo?: string | null;
}

/** Normalized candidate part keys of a package source (any-of match). */
function inlinePartKeys(s: {
  partNo?: string | null;
  wclItemNo?: string | null;
  scannedPartNo?: string | null;
  scannedWclItemNo?: string | null;
}): string[] {
  return [
    ...new Set(
      [s.partNo, s.wclItemNo, s.scannedPartNo, s.scannedWclItemNo]
        .filter((k): k is string => !!k?.trim())
        .map((k) => normalizePartNo(k))
        .filter(Boolean)
    ),
  ];
}

/** Scan-to-part match (owner 2026-12-16): given the pending inline rows and
 *  the decoded scan part key (null = raw could not be decoded to a part),
 *  pick the package to print. A key hit prints its FIRST unprinted row
 *  (multiple pending rows of one part = MPQ order); a decoded key with no
 *  pending hit → no print (not on the list); an undecodable raw keeps the
 *  legacy FIFO behavior — the first pending row. */
export function pickInlineScanTarget(
  pendingRows: InlinePackageRow[],
  scannedKey: string | null
): { target: InlinePackageRow | null; reason: "hit" | "no-match" | "undecoded" } {
  if (scannedKey) {
    const hit = pendingRows.find((p) => p.partKeys.includes(scannedKey));
    if (hit) return { target: hit, reason: "hit" };
    return { target: null, reason: "no-match" };
  }
  return { target: pendingRows[0] ?? null, reason: "undecoded" };
}

/** Merge the order's packages with its apply-list records into the inline
 *  rows. Unprinted packages seed one pending label each (printed 0), so the
 *  page has rows and the scan handler has a target BEFORE the first print —
 *  label_prints is empty until then (owner 2026-12-15 demo). Apply-list
 *  entries are the PRINTED labels (one per inline print): printed = entry
 *  count, verified = applied entries; the backend MOQ wins over the package
 *  qty and the expected total grows to ceil(package qty / per-label qty).
 *  Entries for unknown packages (reprint/scan-ahead rows) keep the entry's
 *  own part identity.
 *  orderPackages: order-level (aggregate scan-record) packages with
 *  picking_item_id NULL — they never appear under items[], so orders picked
 *  in the aggregate mode must seed their rows here too or the page has no
 *  rows at all (owner 2026-12-15 demo follow-up). packageId dedup keeps a
 *  bound row winning over an order-level duplicate. */
export function buildInlinePackages(
  packages: InlinePackageSource[],
  applyEntries: LabelingApplyEntry[],
  orderPackages: InlinePackageSource[] = []
): InlinePackageRow[] {
  const byPkg = new Map<string, InlinePackageRow>();
  const entriesByPkg = new Map<string, LabelingApplyEntry[]>();
  const sourceQty = new Map<string, number>();
  for (const p of [...packages, ...orderPackages]) {
    if (byPkg.has(p.id)) continue;
    sourceQty.set(p.id, p.qty);
    byPkg.set(p.id, {
      packageId: p.id, partNo: p.partNo, qtyPerLabel: p.qty, total: 1, printed: 0, verified: 0,
      partKeys: inlinePartKeys(p),
    });
  }
  for (const l of applyEntries) {
    const list = entriesByPkg.get(l.packageId) ?? [];
    list.push(l);
    entriesByPkg.set(l.packageId, list);
    if (!byPkg.has(l.packageId)) {
      byPkg.set(l.packageId, {
        packageId: l.packageId, partNo: l.partNo || l.raw, qtyPerLabel: l.qtyPerLabel, total: 1, printed: 0, verified: 0,
        partKeys: inlinePartKeys({ partNo: l.partNo, wclItemNo: l.wclItemNo }),
      });
    }
  }
  // Printed labels = apply-list entries (one per inline print); verified =
  // the applied subset. Expected total = ceil(package qty / per-label qty)
  // (chunked rules print several labels per package), floored at the
  // printed count so a row never regresses below its own progress.
  for (const [packageId, list] of entriesByPkg) {
    const row = byPkg.get(packageId)!;
    row.printed = list.length;
    row.verified = list.filter((l) => l.applied).length;
    row.qtyPerLabel = list[list.length - 1].qtyPerLabel;
    const srcQty = sourceQty.get(packageId);
    const expected = srcQty && srcQty > 0 && row.qtyPerLabel > 0
      ? Math.ceil(srcQty / row.qtyPerLabel)
      : 1;
    row.total = Math.max(1, row.printed, expected);
  }
  return [...byPkg.values()];
}

/** Page states of an inline row: a printed-but-unverified label must be
 *  scanned to verify before anything else happens with the package. */
export function inlineRowState(r: InlinePackageRow): "unprinted" | "unverified" | "printable" | "done" {
  if (r.verified < r.printed) return "unverified";
  if (r.printed >= r.total && r.verified >= r.total) return "done";
  return r.printed === 0 ? "unprinted" : "printable";
}
