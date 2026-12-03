// PDA view config (flow-config key pdaViewConfig, resolved via GET /config
// viewConfig; spec docs/superpowers/specs/2026-10-04-pda-app-rewrite-design.md):
// per-list {title, meta[1-2], chip} row rendering + per-detail-page field
// allow-lists. Framework-free — apps/admin keeps a mirror copy
// (apps/admin/utils/viewConfig.ts) for the display-config editor. Must match
// the backend defaults/catalogs in apps/backend/src/config.ts.

import {
  PDA_LIST_KEYS,
  formatListRowTemplate,
  hasListRowContent,
  primaryListRowId,
  type PdaListRow,
  type PdaViewListKey,
} from "./listRowTemplate";

export const PDA_VIEW_LIST_KEYS: PdaViewListKey[] = [...PDA_LIST_KEYS, "stock-search", "label-printing", "labeling", "packaging"];

export interface PdaListViewConfig {
  title: string;
  /** 1–2 meta line templates. */
  meta: string[];
  /** Which field feeds the inline status chip ("none" = hide). */
  chip: string;
}

export type PdaDetailGrouping = "invoice" | "carton" | "part-no";

export const PDA_DETAIL_GROUPINGS: PdaDetailGrouping[] = ["invoice", "carton", "part-no"];

export interface PdaReceivingDetailViewConfig {
  defaultGrouping: PdaDetailGrouping;
  itemFields: string[];
  expandedFields: string[];
}

/** Collapsed-row format for the picking detail unified list: "allocations" =
 *  required qty + per-allocation source chips; "fields" = the itemFields-driven
 *  meta line. Mirrors PdaDetailCollapsedStyle in apps/backend/src/config.ts. */
export type PdaDetailCollapsedStyle = "allocations" | "fields";

export interface PdaDetailViewConfig {
  collapsedStyle?: PdaDetailCollapsedStyle;
  itemFields: string[];
  expandedFields: string[];
  /** pickingDetail only (mirrors apps/backend/src/config.ts): the picking
   *  detail/scan pages' merge-by-part row grouping default (spec
   *  2026-12-15-sz-picking-per-line-and-picking-list-options-design.md). */
  mergeByPart?: boolean;
}

export interface PdaViewConfig {
  lists: Record<PdaViewListKey, PdaListViewConfig>;
  receivingDetail: PdaReceivingDetailViewConfig;
  pickingDetail: PdaDetailViewConfig;
  putAwayDetail: PdaDetailViewConfig;
}

/** Chip field catalog per list ("none" = no chip rendered). Mirrors
 *  PDA_LIST_CHIP_FIELDS in apps/backend/src/config.ts. */
export const PDA_LIST_CHIP_FIELDS: Record<PdaViewListKey, string[]> = {
  receiving: ["status", "remaining_items", "pending_picking_orders", "none"],
  picking: ["status", "allocation_status", "working_by_name", "none"],
  // Labeling (spec 2026-10-28): the picking order-field chips + labelCount.
  labeling: ["status", "allocation_status", "working_by_name", "labelCount", "none"],
  // Label printing (spec 2026-11-02): same catalog as labeling.
  "label-printing": ["status", "allocation_status", "working_by_name", "labelCount", "none"],
  "put-away": ["status", "unboxed_items", "received_items", "none"],
  "goods-verify": ["status", "verified_by", "none"],
  // Pack queue (spec 2026-11-20-pack-at-verify): the `verify` list key stays,
  // its meaning changes — pack progress chips.
  verify: ["remaining_count", "rescanned_qty", "working_by_name", "none"],
  "stock-search": ["none"],
  // Packaging list (spec 2026-11-10): the auto box count / package count chips.
  packaging: ["none", "boxCount", "packageCount"],
};

export type PdaDetailPageKey = "receivingDetail" | "pickingDetail" | "putAwayDetail";

/** Item/expanded field allow-lists per detail page. Mirrors PDA_DETAIL_FIELDS
 *  in apps/backend/src/config.ts. */
export const PDA_DETAIL_FIELDS: Record<PdaDetailPageKey, string[]> = {
  receivingDetail: [
    "wcl_item_no", "part_no", "expected_qty", "received_qty", "po_no", "po_line",
    "box_id", "date_code", "lot_code", "coo", "cow",
    "reserved_qty", "picked_qty", "put_away_qty", "available_qty",
  ],
  pickingDetail: [
    "wcl_item_no", "part_no", "qty", "picked_qty", "allocated_qty", "status",
    "shelf_code", "box_id", "date_code", "lot_code", "coo", "cow", "source",
  ],
  putAwayDetail: [
    "wcl_item_no", "part_no", "expected_qty", "received_qty", "remaining_qty",
    "po_no", "box_id", "date_code", "lot_code", "coo", "cow", "suggested_shelf",
  ],
};

/** Built-in defaults — reproduce the PDA's current rendering. Must match
 *  defaultPdaViewConfig() in apps/backend/src/config.ts. */
export const DEFAULT_PDA_VIEW_CONFIG: PdaViewConfig = {
  lists: {
    receiving: { title: "[name]", meta: ["[supplier_name] · [delivery_date]"], chip: "status" },
    picking: { title: "[order_no]", meta: ["[customer_code] · [po_no]"], chip: "status" },
    labeling: { title: "[order_no]", meta: ["[customer_code] · [ship_to]"], chip: "labelCount" },
    "label-printing": { title: "[order_no]", meta: ["[customer_code] · [ship_to]"], chip: "labelCount" },
    "put-away": { title: "[batch_no]", meta: ["[supplier_name]"], chip: "status" },
    "goods-verify": { title: "[wcl_item_no]", meta: ["[shelf_code] · [box_id]"], chip: "status" },
    // Pack queue (spec 2026-11-20-pack-at-verify): the `verify` key styles the
    // pack queue now — order no + pack progress.
    verify: { title: "[order_no]", meta: ["[rescanned_qty]/[total_qty] · [remaining_count]"], chip: "remaining_count" },
    "stock-search": { title: "[wcl_item_no]", meta: ["[part_no]"], chip: "none" },
    packaging: { title: "[order_no]", meta: ["[customer_code] · [ship_to]"], chip: "boxCount" },
  },
  receivingDetail: {
    defaultGrouping: "invoice",
    itemFields: ["wcl_item_no", "expected_qty", "po_no", "po_line"],
    expandedFields: [
      "expected_qty", "box_id", "po_line", "reserved_qty", "picked_qty",
      "put_away_qty", "available_qty", "date_code", "lot_code", "coo", "cow",
    ],
  },
  pickingDetail: {
    collapsedStyle: "allocations",
    itemFields: ["wcl_item_no", "qty", "picked_qty"],
    expandedFields: ["allocated_qty", "shelf_code", "box_id", "date_code", "lot_code", "coo", "cow", "source"],
    mergeByPart: true,
  },
  putAwayDetail: {
    itemFields: ["wcl_item_no", "expected_qty", "remaining_qty", "suggested_shelf"],
    expandedFields: ["received_qty", "po_no", "box_id", "date_code", "lot_code", "coo", "cow"],
  },
};

export function defaultPdaViewConfig(): PdaViewConfig {
  return JSON.parse(JSON.stringify(DEFAULT_PDA_VIEW_CONFIG)) as PdaViewConfig;
}

// ------------------------------------------------------------------
// List row rendering (title / meta / chip)
// ------------------------------------------------------------------

export interface PdaListRowView {
  title: string;
  /** 0–2 rendered meta lines (empty renders dropped). */
  meta: string[];
  chip: string;
}

/** Render a list row's title + meta lines through the view config. Title
 *  falls back to the default title template, then the row's primary id; meta
 *  lines whose render is empty are dropped. */
export function viewListRow(
  listKey: PdaViewListKey,
  row: PdaListRow,
  view: PdaViewConfig = DEFAULT_PDA_VIEW_CONFIG
): PdaListRowView {
  const cfg = view.lists[listKey] ?? DEFAULT_PDA_VIEW_CONFIG.lists[listKey];
  const rendered = formatListRowTemplate(row, cfg.title, listKey);
  let title = rendered;
  if (!hasListRowContent(title)) {
    const fallback = formatListRowTemplate(row, DEFAULT_PDA_VIEW_CONFIG.lists[listKey].title, listKey);
    title = hasListRowContent(fallback) ? fallback : primaryListRowId(listKey, row);
  }
  const meta = cfg.meta
    .map((template) => formatListRowTemplate(row, template, listKey))
    .filter((line) => hasListRowContent(line))
    .slice(0, 2);
  return { title, meta, chip: cfg.chip };
}

/** Which statusLabel method + status code a status chip renders through. */
export type ListChipSpec =
  | {
      kind: "status";
      status: string;
      labelFn: "receiving" | "picking" | "putAway" | "goodsVerify" | "allocation";
    }
  | { kind: "label"; labelKey: string; params?: Record<string, unknown>; cls?: string }
  | null;

const STATUS_LABEL_FN: Record<PdaViewListKey, NonNullable<Extract<ListChipSpec, { kind: "status" }>["labelFn"]>> = {
  receiving: "receiving",
  picking: "picking",
  labeling: "picking",
  "label-printing": "picking",
  "put-away": "putAway",
  "goods-verify": "goodsVerify",
  verify: "picking",
  packaging: "picking",
  "stock-search": "receiving",
};

function num(row: PdaListRow, field: string): number {
  const v = row[field];
  return typeof v === "number" ? v : Number(v ?? 0) || 0;
}

/** Resolve the configured chip field of a list row to a render spec (null =
 *  hide the chip). `statusLabelFn` overrides the default status-label method
 *  (the put-away list shows receiving statuses in candidate mode). */
export function viewListChip(
  listKey: PdaViewListKey,
  row: PdaListRow,
  view: PdaViewConfig = DEFAULT_PDA_VIEW_CONFIG,
  opts: { statusLabelFn?: NonNullable<Extract<ListChipSpec, { kind: "status" }>["labelFn"]> } = {}
): ListChipSpec {
  const chip = (view.lists[listKey] ?? DEFAULT_PDA_VIEW_CONFIG.lists[listKey]).chip;
  if (!chip || chip === "none") return null;
  const statusFn = opts.statusLabelFn ?? STATUS_LABEL_FN[listKey];
  switch (chip) {
    case "status": {
      const status = String(row.status ?? "");
      return status ? { kind: "status", status, labelFn: statusFn } : null;
    }
    case "allocation_status": {
      const status = String(row.allocationStatus ?? "");
      return status ? { kind: "status", status, labelFn: "allocation" } : null;
    }
    case "working_by_name": {
      const name = row.workingByName;
      return name ? { kind: "label", labelKey: "picking.lockedBy", params: { name }, cls: "badge--pending" } : null;
    }
    // Labeling / label-printing lists (specs 2026-10-28 / 2026-11-02): the
    // live matched label count.
    case "labelCount":
      return num(row, "labelCount") > 0
        ? {
            kind: "label",
            labelKey: listKey === "label-printing" ? "labelPrinting.labelsChip" : "labeling.labelsChip",
            params: { count: num(row, "labelCount") },
            cls: "badge--pending",
          }
        : null;
    // Packaging list (spec 2026-11-10): the queue's auto box / package counts.
    case "boxCount":
      return num(row, "boxCount") > 0
        ? { kind: "label", labelKey: "packaging.boxesChip", params: { count: num(row, "boxCount") }, cls: "badge--pending" }
        : null;
    // Pack queue (spec 2026-11-20-pack-at-verify): the `verify` list key is
    // the pack queue now — remaining pack work / packed progress chips.
    case "remaining_count":
      return num(row, "remainingCount") > 0
        ? { kind: "label", labelKey: "pack.chips.remaining", params: { count: num(row, "remainingCount") }, cls: "badge--pending" }
        : null;
    case "rescanned_qty":
      return {
        kind: "label",
        labelKey: "pack.chips.progress",
        params: { rescanned: num(row, "rescannedQty"), total: num(row, "totalQty") },
        cls: "badge--pending",
      };
    case "packageCount":
      return {
        kind: "label",
        labelKey: "viewConfig.chips.packageCount",
        params: { count: num(row, "packageCount") },
        cls: "badge--pending",
      };
    case "verified_by": {
      const name = row.verifiedBy;
      return name ? { kind: "label", labelKey: "viewConfig.chips.verifiedBy", params: { name }, cls: "badge--clear" } : null;
    }
    case "remaining_items":
      return num(row, "remainingItems") > 0
        ? { kind: "label", labelKey: "receiving.remaining", params: { count: num(row, "remainingItems") }, cls: "badge--pending" }
        : null;
    case "pending_picking_orders":
      return num(row, "pendingPickingOrders") > 0
        ? { kind: "label", labelKey: "viewConfig.chips.pendingPickingOrders", params: { count: num(row, "pendingPickingOrders") }, cls: "badge--pending" }
        : null;
    case "unboxed_items":
      return num(row, "unboxedItems") > 0
        ? { kind: "label", labelKey: "putAway.unboxedItems", params: { count: num(row, "unboxedItems") }, cls: "badge--pending" }
        : null;
    case "received_items":
      return { kind: "label", labelKey: "viewConfig.chips.receivedItems", params: { count: num(row, "receivedItems") }, cls: "badge--clear" };
    case "package_count":
      return { kind: "label", labelKey: "viewConfig.chips.packageCount", params: { count: num(row, "packageCount") }, cls: "badge--pending" };
    case "verify_verified_count":
      return {
        kind: "label",
        labelKey: "common.packagesVerified",
        params: { verified: num(row, "verifyVerifiedCount"), total: num(row, "packageCount") },
        cls: "badge--pending",
      };
    case "verified_count":
      return {
        kind: "label",
        labelKey: "common.packagesVerified",
        params: { verified: num(row, "verifiedCount"), total: num(row, "packageCount") },
        cls: "badge--pending",
      };
    default:
      return null;
  }
}

// ------------------------------------------------------------------
// Detail-page field rendering
// ------------------------------------------------------------------

const NO_DATA = "—";

function text(value: unknown): string {
  if (value === null || value === undefined || value === "") return NO_DATA;
  return String(value);
}

interface ReceivingItemLike {
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  receivedQty: number;
  pickedQty: number;
  putAwayQty: number;
  allocatedQty: number;
  ctnNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
}

/** Value of one receivingDetail field for a receiving item. */
export function receivingItemFieldValue(field: string, item: ReceivingItemLike): string {
  switch (field) {
    case "wcl_item_no": return text(item.wclItemNo ?? item.partNo);
    case "part_no": return text(item.partNo);
    case "expected_qty": return String(item.lineQty ?? NO_DATA);
    case "received_qty": return String(item.receivedQty);
    case "po_no": return text(item.poNo);
    case "po_line": return text(item.poLine);
    case "box_id": return text(item.ctnNo);
    case "date_code": return text(item.dateCode);
    case "lot_code": return text(item.lotCode);
    case "coo": return text(item.coo);
    case "cow": return text(item.cow);
    case "reserved_qty": return String(item.allocatedQty);
    case "picked_qty": return String(item.pickedQty);
    case "put_away_qty": return String(item.putAwayQty);
    case "available_qty": return String(item.receivedQty - item.pickedQty - item.putAwayQty - item.allocatedQty);
    default: return NO_DATA;
  }
}

interface PutAwayItemLike {
  partNo: string;
  wclItemNo: string | null;
  lineQty: number | null;
  receivedQty: number;
  remainingQty: number;
  /** Plain-text carton number (箱號) — both put-away backends send it;
   *  null/omitted when the receiving line carries none. */
  ctnNo?: string | null;
  /** CN put-away only: the invoice item's PO no — standard backends omit
   *  the field (renders the no-data dash there). */
  poNo?: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  suggestedShelfCode?: string | null;
  suggestedBoxId?: string | null;
}

/** Value of one putAwayDetail field for a put-away expected item. */
export function putAwayItemFieldValue(field: string, item: PutAwayItemLike): string {
  switch (field) {
    case "wcl_item_no": return text(item.wclItemNo ?? item.partNo);
    case "part_no": return text(item.partNo);
    case "expected_qty": return String(item.lineQty ?? NO_DATA);
    case "received_qty": return String(item.receivedQty);
    case "remaining_qty": return String(item.remainingQty);
    case "po_no": return text(item.poNo);
    case "box_id": return text(item.ctnNo);
    case "date_code": return text(item.dateCode);
    case "lot_code": return text(item.lotCode);
    case "coo": return text(item.coo);
    case "cow": return text(item.cow);
    case "suggested_shelf":
      return item.suggestedShelfCode
        ? item.suggestedBoxId
          ? `${item.suggestedShelfCode} / ${item.suggestedBoxId}`
          : item.suggestedShelfCode
        : NO_DATA;
    default: return NO_DATA;
  }
}

/** Detail fields that identify the row (rendered as the title, not a field). */
export const IDENTITY_DETAIL_FIELDS = new Set(["wcl_item_no", "part_no"]);

/** Fields a picking item GROUP can render collapsed (lot-level fields only
 *  make sense inside the expanded allocation rows). */
export const PICKING_GROUP_FIELDS = new Set(["wcl_item_no", "part_no", "qty", "picked_qty", "allocated_qty", "status"]);
