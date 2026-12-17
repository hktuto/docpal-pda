/**
 * PickingListDocument (backend picking-list document model) → PrintDocument.
 *
 * The document JSON comes from GET /admin/picking-orders/:id/picking-list-document
 * (see utils/flowApi.ts getPickingListDocument); the model mirrors
 * apps/backend/src/export/picking-list/model.ts, declared locally in the
 * same style as the other flowApi DTOs. The row semantics mirror the xlsx
 * renderer (apps/backend/src/export/picking-list/render/default.ts):
 *   - 8 columns: Item Qty | Allocated Qty | Picked Qty | Source |
 *     Location (Shelf) | Date Code | Lot Code | COO / COW;
 *   - a group's first row carries the 3 item columns, continuations blank;
 *   - lot alloc → Source "Shelf", coo/cow joined " / ";
 *   - receiving alloc → Source "Receiving {batchNo}", Location "(dock)";
 *   - UNALLOCATED footer row when group.qty > Σ alloc.qty (shortfall shown
 *     as "UNALLOCATED (n)" in Source); "(no allocation)" single row when a
 *     group has no allocs;
 *   - a thin blank separator row between groups; Generated At renders as a
 *     foot line below the table.
 *
 * Warehouse variants: the document JSON carries the instance's warehouse
 * (WAREHOUSE_CODE; attached by the backend route). "sz" renders the SZ
 * layout instead — one product row per picking item line (lines NOT merged
 * by part_no), columns WCL Item No | Order No | Line No | …
 * mirroring apps/backend/src/export/picking-list/render/sz.ts, and no
 * totals row. Anything else keeps the default merged layout above.
 */
import type { PrintDocument } from "~/utils/documentPrint";

// ---- backend model mirror (apps/backend/src/export/picking-list/model.ts) ----

export interface PickingListDocument {
  head: {
    orderId: string; // picking_orders.id — QR order-link payload
    orderNo: string;
    poNo: string | null;
    customerCode: string | null;
    deliveryDate: string | null;
    shipTo: string | null;
    orgId: number | null;
    subInventoryCode: string | null;
    status: string;
    allocationStatus: string;
    remark: string | null;
  };
  generatedAt: string; // ISO timestamp, set by data assembly
  groups: PickingListGroup[]; // items already merged by part_no, first-seen order
  // Rendering option stamped by the backend route from ?dateCodes=
  // (default "per-row"): "same-row" collapses a line's allocations into its
  // single SZ product row (spec 2026-12-03-sz-picking-per-line-and-picking-
  // list-options-design.md). The default (HK) layout ignores it.
  dateCodeLayout?: "per-row" | "same-row";
  // Instance warehouse (WAREHOUSE_CODE env, attached by the route — NOT part
  // of the semantic document). Client-side renderers (the admin PNG print)
  // branch on it to mirror the warehouse-scoped xlsx layout ("sz" = per-line
  // SZ layout); absent/"hk" keeps the merged default layout.
  warehouse?: string;
}

export interface PickingListGroup {
  partNo: string; // the WCL item no (picking_items.part_no)
  mfrPartNo: string | null; // parts master part_no (real manufacturer part no)
  brand: string | null; // parts.brand — the per-brand date-code render context
  qty: number;
  allocatedQty: number;
  pickedQty: number;
  allocs: PickingListAlloc[]; // already merged by location/date-code/COO key
  lines: PickingListLine[]; // unmerged per picking-item rows (SZ layout)
}

export interface PickingListLine {
  orderNo: string | null; // upstream customer order no (additional_data passthrough)
  lineNumber: number | null; // upstream Oracle line number
  mfrPartNo: string | null;
  // Customer refs from the DocPal oracle order-item-refs API (SZ only; null
  // when the line has no order_no or the API was unreachable).
  custPoNo: string | null;
  custPartNo: string | null;
  qty: number;
  allocatedQty: number;
  pickedQty: number;
  allocs: PickingListAlloc[]; // this line's allocations, merged by location key
}

export type PickingListAlloc =
  | {
      kind: "lot";
      shelfCode: string | null;
      boxId: string | null;
      dateCode: string | null;
      lotCode: string | null;
      coo: string | null;
      cow: string | null;
      orgId: number | null;
      subInventoryCode: string | null;
      qty: number;
    }
  | { kind: "receiving"; receivingBatchNo: string | null; qty: number };

// ---- renderer column mirror (render/default.ts colWidths, normalized) ----

const PICKING_COLUMN_WIDTHS = [10, 12, 10, 18, 16, 12, 12, 12];
const PICKING_COLUMN_HEADERS = [
  "Item Qty",
  "Allocated Qty",
  "Picked Qty",
  "Source",
  "Location (Shelf)",
  "Date Code",
  "Lot Code",
  "COO / COW",
];
const PICKING_RIGHT_ALIGNED = new Set(["Item Qty", "Allocated Qty", "Picked Qty"]);

const BLANK_ROW: (string | number)[] = PICKING_COLUMN_HEADERS.map(() => "");

// SZ layout (apps/backend/src/export/picking-list/render/sz.ts): one product
// row per picking item — same-part lines are NOT merged — each carrying
// Part No / WCL Item No / Order No / Line No.
const SZ_COLUMN_WIDTHS = [26, 18, 8, 16, 18, 10, 12, 10, 32, 12, 12];
const SZ_COLUMN_HEADERS = [
  "WCL Item No",
  "Order No",
  "Line No",
  "Cust PO No",
  "Cust Part No",
  "Item Qty",
  "Allocated Qty",
  "Picked Qty",
  "Allocation",
  "Lot Code",
  "COO / COW",
];

/** The admin allocation-tooltip summary (mirrors render/sz.ts allocSummary):
 *  `{shelf}{box}-{dateCode}{coo} x {qty}`; receiving (dock) sources print
 *  `Receiving {batch} x {qty}`. */
function szAllocSummary(a: PickingListAlloc): string {
  if (a.kind === "lot") {
    const loc = [a.shelfCode ?? "", a.boxId ?? ""].filter(Boolean).join("");
    const dc = [a.dateCode ?? "", a.coo ?? ""].join("");
    return `${loc}-${dc} x ${a.qty}`;
  }
  return `Receiving ${a.receivingBatchNo ?? ""} x ${a.qty}`.trim();
}

function buildDefaultRows(groups: PickingListGroup[]): (string | number)[][] {
  const rows: (string | number)[][] = [];
  for (const [groupIdx, group] of groups.entries()) {
    const groupBase: (string | number)[] = [group.qty, group.allocatedQty, group.pickedQty];
    const blankBase: (string | number)[] = ["", "", ""];
    if (group.allocs.length > 0) {
      let allocSum = 0;
      let first = true;
      for (const a of group.allocs) {
        const base = first ? groupBase : blankBase;
        first = false;
        allocSum += a.qty;
        if (a.kind === "lot") {
          rows.push([
            ...base,
            "Shelf",
            a.shelfCode ?? "",
            a.dateCode ?? "",
            a.lotCode ?? "",
            [a.coo ?? "", a.cow ?? ""].join(" / "),
          ]);
        } else {
          rows.push([...base, `Receiving ${a.receivingBatchNo ?? ""}`.trim(), "(dock)", "", "", ""]);
        }
      }
      if (group.qty > allocSum) {
        rows.push([...blankBase, `UNALLOCATED (${group.qty - allocSum})`, "", "", "", ""]);
      }
    } else {
      rows.push([...groupBase, "(no allocation)", "", "", "", ""]);
    }
    if (groupIdx < groups.length - 1) rows.push([...BLANK_ROW]); // blank separator between part blocks
  }
  return rows;
}

/** One row per allocation (default): the line columns sit on the first
 *  allocation row, continuations carry only allocation info. Mirrors
 *  render/sz.ts pushAllocRows. */
/** One row per allocation (CR-080 follow-up 2026-12-03): NO line-total row
 *  — after the split every row's qty IS that allocation's qty (Allocated
 *  Qty), Item/Picked stay blank; identity columns repeat. Mirrors
 *  render/sz.ts pushAllocRows. */
function buildSzPerRowRows(groups: PickingListGroup[]): (string | number)[][] {
  const rows: (string | number)[][] = [];
  for (const [groupIdx, group] of groups.entries()) {
    for (const line of group.lines) {
      const identity: (string | number)[] = [
        group.partNo,
        line.orderNo ?? "",
        line.lineNumber ?? "",
        line.custPoNo ?? "",
        line.custPartNo ?? "",
      ];
      if (line.allocs.length === 0) {
        rows.push([...identity, line.qty, line.allocatedQty, line.pickedQty, "(no allocation)", "", ""]);
        continue;
      }
      let allocSum = 0;
      for (const a of line.allocs) {
        allocSum += a.qty;
        rows.push([
          ...identity,
          "",
          a.qty,
          "",
          szAllocSummary(a),
          a.kind === "lot" ? (a.lotCode ?? "") : "",
          a.kind === "lot" ? [a.coo ?? "", a.cow ?? ""].join(" / ") : "",
        ]);
      }
      if (line.qty > allocSum) {
        rows.push([...identity, "", "", "", `UNALLOCATED (${line.qty - allocSum})`, "", ""]);
      }
    }
    if (groupIdx < groups.length - 1) {
      rows.push(SZ_COLUMN_HEADERS.map(() => "")); // blank separator between part blocks
    }
  }
  return rows;
}

/** dateCodeLayout "same-row": the whole line collapses into ONE row — the
 *  Allocation cell carries the comma-joined per-allocation summaries
 *  (UNALLOCATED shortfall last); Lot Code / COO-COW join element-aligned.
 *  Mirrors render/sz.ts pushSameRow. */
function buildSzSameRowRows(groups: PickingListGroup[]): (string | number)[][] {
  const rows: (string | number)[][] = [];
  for (const [groupIdx, group] of groups.entries()) {
    for (const line of group.lines) {
      const lineBase: (string | number)[] = [
        group.partNo,
        line.orderNo ?? "",
        line.lineNumber ?? "",
        line.custPoNo ?? "",
        line.custPartNo ?? "",
        line.qty,
        line.allocatedQty,
        line.pickedQty,
      ];
      if (line.allocs.length === 0) {
        rows.push([...lineBase, "(no allocation)", "", ""]);
        continue;
      }
      let allocSum = 0;
      const summary: string[] = [];
      const lotCode: string[] = [];
      const cooCow: string[] = [];
      for (const a of line.allocs) {
        allocSum += a.qty;
        summary.push(szAllocSummary(a));
        if (a.kind === "lot") {
          lotCode.push(a.lotCode ?? "");
          cooCow.push([a.coo ?? "", a.cow ?? ""].join(" / "));
        } else {
          lotCode.push("");
          cooCow.push("");
        }
      }
      if (line.qty > allocSum) summary.push(`UNALLOCATED (${line.qty - allocSum})`);
      rows.push([...lineBase, summary.join(", "), lotCode.join(", "), cooCow.join(", ")]);
    }
    if (groupIdx < groups.length - 1) {
      rows.push(SZ_COLUMN_HEADERS.map(() => "")); // blank separator between part blocks
    }
  }
  return rows;
}

function buildSzRows(groups: PickingListGroup[], sameRow: boolean): (string | number)[][] {
  return sameRow ? buildSzSameRowRows(groups) : buildSzPerRowRows(groups);
}

export function pickingListDocToPrintDoc(doc: PickingListDocument): PrintDocument {
  const { head } = doc;
  const isSz = doc.warehouse === "sz";
  const colHeaders = isSz ? SZ_COLUMN_HEADERS : PICKING_COLUMN_HEADERS;
  const colWidths = isSz ? SZ_COLUMN_WIDTHS : PICKING_COLUMN_WIDTHS;
  const colWidthSum = colWidths.reduce((s, w) => s + w, 0);
  const rows = isSz ? buildSzRows(doc.groups, doc.dateCodeLayout === "same-row") : buildDefaultRows(doc.groups);
  const totalsPad: (string | number)[] = ["", "", "", ""];

  return {
    title: `Picking List — ${head.orderNo}`,
    ref: head.orderNo,
    head: [
      ["Order No", head.orderNo],
      ["Customer", head.customerCode ?? ""],
      ["Delivery Date", head.deliveryDate ?? ""],
      ["Ship To", head.shipTo ?? ""],
      ["Remark", head.remark ?? ""],
    ],
    table: {
      columns: colHeaders.map((header, i) => ({
        header,
        weight: colWidths[i]! / colWidthSum,
        align: PICKING_RIGHT_ALIGNED.has(header) ? ("right" as const) : ("left" as const),
      })),
      rows,
      // The SZ xlsx has no totals row — the print mirrors it.
      totals: isSz ? [] : [
        "Total",
        doc.groups.reduce((s, g) => s + g.qty, 0),
        doc.groups.reduce((s, g) => s + g.allocatedQty, 0),
        doc.groups.reduce((s, g) => s + g.pickedQty, 0),
        ...totalsPad,
      ],
    },
    foot: [`Generated At: ${doc.generatedAt}`],
    qr: { payload: `warehouse://picking/${head.orderId}` },
    orientation: "landscape",
  };
}
