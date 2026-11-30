import type {
  InternalTransferBatchEntryInput,
  InternalTransferPackageRow,
  InternalTransferPickingItem,
} from "~/services/types";
import { normalizePartNo } from "~/utils/text";

export interface InternalTransferItemGroup {
  key: string;
  partNo: string;
  wclItemNo: string | null;
  items: InternalTransferPickingItem[];
  totalQty: number;
  pickedQty: number;
  shelfableQty: number;
  promisedQty: number;
  promisedOrders: string[];
}

/** Group repeated lines by the backend's WCL-first identity. Never regroup by
 * partNo alone: the same supplier part may belong to several WCL items. */
export function groupInternalTransferItems(items: InternalTransferPickingItem[]): InternalTransferItemGroup[] {
  const byKey = new Map<string, InternalTransferItemGroup>();
  for (const item of items) {
    let group = byKey.get(item.groupKey);
    if (!group) {
      group = {
        key: item.groupKey,
        partNo: item.partNo,
        wclItemNo: item.wclItemNo,
        items: [],
        totalQty: 0,
        pickedQty: 0,
        shelfableQty: 0,
        promisedQty: 0,
        promisedOrders: [],
      };
      byKey.set(item.groupKey, group);
    }
    group.items.push(item);
    group.totalQty += item.qty;
    group.pickedQty += item.pickedQty;
    group.shelfableQty += item.shelfableQty;
    group.promisedQty += item.promisedQty;
  }
  for (const group of byKey.values()) {
    group.promisedOrders = [
      ...new Set(
        group.items.flatMap((item) =>
          (item.promisedOrders ?? "").split(",").map((order) => order.trim()).filter(Boolean)
        )
      ),
    ];
  }
  return [...byKey.values()];
}

export interface InternalTransferDateRow {
  key: string;
  /** Canonical YYWW used for request prefill; null means FIFO/unspecified. */
  dateCode: string | null;
  brand: string | null;
  /** Display guidance only; never treat raw source quantities as eligible qty. */
  sources: string[];
}

/** One Split action per date, including package-only remainders. Exact eligible
 * per-date quantity is deliberately left to the backend preview. */
export function internalTransferDateRows(
  group: InternalTransferItemGroup,
  packages: InternalTransferPackageRow[]
): InternalTransferDateRow[] {
  const rows = new Map<string, InternalTransferDateRow>();
  const add = (dateCode: string | null, brand: string | null, source?: string | null) => {
    const date = dateCode || null;
    const key = date ?? "__fifo__";
    let row = rows.get(key);
    if (!row) {
      row = { key, dateCode: date, brand, sources: [] };
      rows.set(key, row);
    }
    row.brand = row.brand ?? brand;
    if (source && !row.sources.includes(source)) row.sources.push(source);
  };
  for (const line of group.items) {
    for (const allocation of line.allocations) {
      if (allocation.qty <= 0) continue;
      add(
        allocation.dateCode,
        allocation.brand ?? null,
        allocation.shelfCode ?? allocation.boxId ?? allocation.receivingBatchNo ?? allocation.ctnNo
      );
    }
  }
  const itemIds = new Set(group.items.map((line) => line.id));
  for (const pkg of packages) {
    if (!itemIds.has(pkg.transferItemId) || pkg.qty <= 0 || pkg.shelfCode || pkg.pickingPackageId) continue;
    add(pkg.dateCode, pkg.brand ?? null, pkg.lotCode);
  }
  return [...rows.values()].sort((a, b) => {
    if (a.dateCode === null) return 1;
    if (b.dateCode === null) return -1;
    return a.dateCode.localeCompare(b.dateCode);
  });
}

export function internalTransferPendingQty(
  entries: InternalTransferBatchEntryInput[],
  groupKey?: string,
  excludeEntryId?: string
): number {
  return entries.reduce(
    (sum, entry) =>
      sum + (entry.entryId !== excludeEntryId && (!groupKey || entry.groupKey === groupKey) ? entry.qty : 0),
    0
  );
}

export function internalTransferEntryCapacity(
  group: InternalTransferItemGroup,
  entries: InternalTransferBatchEntryInput[],
  excludeEntryId?: string
): number {
  return Math.max(0, group.shelfableQty - internalTransferPendingQty(entries, group.key, excludeEntryId));
}

/**
 * Set/unset the trusted whole-remainder entry for one group. Existing QR/manual
 * entries remain intact; checking replaces only this group's previous `all`
 * entry, so repeated toggles and mixed modes never double count.
 */
export function setInternalTransferAllSelection(
  entries: InternalTransferBatchEntryInput[],
  group: InternalTransferItemGroup,
  checked: boolean,
  entryId: string
): InternalTransferBatchEntryInput[] {
  const withoutAll = entries.filter((entry) => !(entry.groupKey === group.key && entry.mode === "all"));
  if (!checked) return withoutAll;
  const qty = internalTransferEntryCapacity(group, withoutAll);
  if (qty <= 0) return withoutAll;
  return [...withoutAll, { entryId, groupKey: group.key, mode: "all", qty }];
}

export function upsertInternalTransferEntry(
  entries: InternalTransferBatchEntryInput[],
  entry: InternalTransferBatchEntryInput
): InternalTransferBatchEntryInput[] {
  const index = entries.findIndex((candidate) => candidate.entryId === entry.entryId);
  if (index < 0) return [...entries, entry];
  return entries.map((candidate, candidateIndex) => (candidateIndex === index ? entry : candidate));
}

export function removeInternalTransferEntry(
  entries: InternalTransferBatchEntryInput[],
  entryId: string
): InternalTransferBatchEntryInput[] {
  return entries.filter((entry) => entry.entryId !== entryId);
}

export function internalTransferEntryIsChecked(
  entries: InternalTransferBatchEntryInput[],
  groupKey: string
): boolean {
  return entries.some((entry) => entry.groupKey === groupKey && entry.mode === "all");
}

/** Local edits may rebalance a checked remainder around QR/manual entries.
 * Never call this from server reload handling: reviewed/server-stale quantities
 * must remain explicit rather than silently changing. */
export function rebalanceInternalTransferAllSelections(
  groups: InternalTransferItemGroup[],
  entries: InternalTransferBatchEntryInput[]
): InternalTransferBatchEntryInput[] {
  let next = entries;
  for (const entry of entries) {
    if (entry.mode !== "all") continue;
    const group = groups.find((candidate) => candidate.key === entry.groupKey);
    if (!group) continue;
    const qty = internalTransferEntryCapacity(group, next, entry.entryId);
    if (qty <= 0) next = removeInternalTransferEntry(next, entry.entryId);
    else if (qty !== entry.qty) next = upsertInternalTransferEntry(next, { ...entry, qty });
  }
  return next;
}

export function internalTransferBatchTotal(entries: InternalTransferBatchEntryInput[]): number {
  return internalTransferPendingQty(entries);
}

/** Display-only filtering never mutates the pending batch. Groups with pending
 * entries stay visible even when hide-completed is enabled. */
export function filterInternalTransferGroups(
  groups: InternalTransferItemGroup[],
  search: string,
  hideCompleted: boolean,
  entries: InternalTransferBatchEntryInput[]
): InternalTransferItemGroup[] {
  const term = normalizePartNo(search.trim());
  return groups.filter((group) => {
    const pending = internalTransferPendingQty(entries, group.key);
    if (hideCompleted && group.shelfableQty <= 0 && pending === 0) return false;
    if (!term) return true;
    const values: (string | null | undefined)[] = [
      group.partNo,
      group.wclItemNo,
      ...group.promisedOrders,
      ...group.items.flatMap((item) => [
        item.poNo,
        String(item.lineNumber ?? ""),
        ...item.allocations.flatMap((allocation) => [
          allocation.shelfCode,
          allocation.boxId,
          allocation.dateCode,
          allocation.lotCode,
          allocation.receivingBatchNo,
          allocation.ctnNo,
        ]),
      ]),
    ];
    return values.some((value) => value && normalizePartNo(value).includes(term));
  });
}

/** Reloads never rewrite pending quantities. Instead, entries whose group no
 * longer has enough shelfable stock are marked for correction/re-preview. */
export function staleInternalTransferEntryIds(
  groups: InternalTransferItemGroup[],
  entries: InternalTransferBatchEntryInput[]
): Set<string> {
  const byKey = new Map(groups.map((group) => [group.key, group]));
  const stale = new Set<string>();
  const handledGroups = new Set<string>();
  for (const entry of entries) {
    const group = byKey.get(entry.groupKey);
    if (!group) {
      stale.add(entry.entryId);
      continue;
    }
    if (handledGroups.has(group.key)) continue;
    handledGroups.add(group.key);
    const groupEntries = entries.filter((candidate) => candidate.groupKey === group.key);
    const total = internalTransferPendingQty(groupEntries, group.key);
    const hasAll = groupEntries.some((candidate) => candidate.mode === "all");
    if (total > group.shelfableQty || (hasAll && total !== group.shelfableQty)) {
      for (const candidate of groupEntries) stale.add(candidate.entryId);
    }
  }
  return stale;
}
