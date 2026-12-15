import { normalizePartNo } from "~/utils/text";
import { putAwayItemFieldValue } from "~/utils/viewConfig";
import type { PutAwayExpectedItem } from "~/services/types";

/** One put-away card: all visible lines of the same part on the order,
 *  merged for display (spec 2026-10-05-put-away-part-grouping-design).
 *  The per-line rows are kept in `items` — writes stay per-line. */
export interface PutAwayItemGroup {
  /** Group identity = normalizePartNo(partNo); also the card's scroll anchor. */
  key: string;
  partNo: string;
  wclItemNo: string | null;
  /** Member lines in list order. */
  items: PutAwayExpectedItem[];
  /** Summed qty fields (lineQty null when any member is null). */
  lineQty: number | null;
  receivedQty: number;
  pickedQty: number;
  putAwayQty: number;
  /** Qty allocated to picking orders — excluded from the backend remaining
   *  guard, so it must NOT count toward the card's Done display. */
  allocatedQty: number;
  remainingQty: number;
  /** Staged (unboxed) scan qty across the member lines. */
  stagedQty: number;
}

/** Group visible put-away lines by part number (space-insensitive), in first-
 *  appearance order. Single-member groups render exactly like the old cards. */
export function groupPutAwayItems(
  items: PutAwayExpectedItem[],
  stagedQtyByItem: Record<string, number>
): PutAwayItemGroup[] {
  const groups: PutAwayItemGroup[] = [];
  const byKey = new Map<string, PutAwayItemGroup>();
  for (const item of items) {
    const key = normalizePartNo(item.partNo);
    let group = byKey.get(key);
    if (!group) {
      group = {
        key,
        partNo: item.partNo,
        wclItemNo: item.wclItemNo,
        items: [],
        lineQty: 0,
        receivedQty: 0,
        pickedQty: 0,
        putAwayQty: 0,
        allocatedQty: 0,
        remainingQty: 0,
        stagedQty: 0,
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push(item);
    if (item.lineQty == null) group.lineQty = null;
    else if (group.lineQty != null) group.lineQty += item.lineQty;
    group.receivedQty += item.receivedQty;
    group.pickedQty += item.pickedQty;
    group.putAwayQty += item.putAwayQty;
    group.allocatedQty += item.allocatedQty;
    group.remainingQty += item.remainingQty;
    group.stagedQty += stagedQtyByItem[item.id] ?? 0;
  }
  return groups;
}

/** Display-side "fully scanned" check: put-away + staged scans vs the qty
 *  this flow must handle (received − picked). Deliberately ignores
 *  allocatedQty — the backend remaining guard nets allocated stock out
 *  (remainingQty ≤ 0 with zero scans when picking reserved it all), which
 *  must not mark the card Done while the operator has unscanned pieces.
 *  2026-11-XX user report: 未 scan 曬但顯示已經 scan 完. */
export function putAwayGroupComplete(group: PutAwayItemGroup): boolean {
  return group.putAwayQty + group.stagedQty >= group.receivedQty - group.pickedQty;
}

/** Shared display-side "fully done" check (dimmed + done chip in the panel,
 *  and the hide-done toggle): complete AND nothing still staged. The toggle
 *  hides exactly the cards the panel would render dimmed — same semantics
 *  by construction. */
export function putAwayGroupDone(group: PutAwayItemGroup): boolean {
  return putAwayGroupComplete(group) && group.stagedQty === 0;
}

/** The "隱藏已上架項目" toggle (owner 2026-12-15): drop the fully done groups
 *  from the display list. Scan matching is unaffected — it never goes
 *  through the display chain. */
export function hidePutAwayDoneGroups(
  groups: PutAwayItemGroup[]
): PutAwayItemGroup[] {
  return groups.filter((g) => !putAwayGroupDone(g));
}

/** Qty catalog fields are summed; batch/location fields render the distinct
 *  member values joined (empty excluded, all empty → the no-data dash) —
 *  po_no/box_id included once putAwayItemFieldValue learned the CN DTO
 *  fields (box_id = carton 箱號 on both backends; po_no CN-only). */
const GROUP_SUM_FIELDS = new Set(["expected_qty", "received_qty", "remaining_qty"]);

export function putAwayGroupFieldValue(field: string, group: PutAwayItemGroup): string {
  if (GROUP_SUM_FIELDS.has(field)) {
    switch (field) {
      case "expected_qty": return String(group.lineQty ?? "—");
      case "received_qty": return String(group.receivedQty);
      default: return String(group.remainingQty);
    }
  }
  const distinct = [
    ...new Set(
      group.items
        .map((item) => putAwayItemFieldValue(field, item))
        .filter((v) => v && v !== "—")
    ),
  ];
  return distinct.length ? distinct.join(" / ") : "—";
}

/** Lines a skip-scan shelf commit writes (spec 2026-11-04): every member
 *  line of the selected groups with qty still to put away, one entry per
 *  line with qty = remainingQty (server-netted in standard mode, locally
 *  netted in CN mode). Batch fields ride on the item from the receiving
 *  declaration. */
export function skipScanLines(
  groups: PutAwayItemGroup[],
  selectedKeys: Set<string>
): { item: PutAwayExpectedItem; qty: number }[] {
  const out: { item: PutAwayExpectedItem; qty: number }[] = [];
  for (const group of groups) {
    if (!selectedKeys.has(group.key)) continue;
    for (const item of group.items) {
      if (item.remainingQty > 0) out.push({ item, qty: item.remainingQty });
    }
  }
  return out;
}

/** The group's shelf suggestion for the collapsed meta line: the backend
 *  already sends one comma-joined shelf list per part (2026-12-11 rule), so
 *  all members of a part group normally agree — the distinct join just
 *  normalises whitespace variations. Null when no member has a suggestion —
 *  the meta segment is then omitted. */
export function putAwayGroupSuggestion(group: PutAwayItemGroup): string | null {
  const shelves = [
    ...new Set(
      group.items
        .map((i) => i.suggestedShelfCode)
        .filter((v): v is string => !!v)
    ),
  ];
  return shelves.length ? shelves.join(" / ") : null;
}
