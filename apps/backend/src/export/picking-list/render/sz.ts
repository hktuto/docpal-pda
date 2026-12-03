// Picking-list SZ warehouse variant (WAREHOUSE_CODE=sz). The SZ layout does
// NOT merge picking items sharing a part number into one block — it prints
// one product row per picking-item line, each carrying the upstream
// order_no (additional_data passthrough) and line_number, with that line's
// own allocation rows beneath. Data assembly and the document model are
// shared with the default renderer; only the layout differs.
// Layout v1 — pending the real SZ sample workbook for fine-tuning (column
// order, widths, grouping); the per-line structure itself is final.
// Registered warehouse-scoped: wins over the default on the SZ instance
// only (see export/registry.ts + export/warehouse.ts).

import ExcelJS from "exceljs";
import { registerRenderer } from "../../registry.js";
import type { PickingListAlloc, PickingListDocument, PickingListLine } from "../model.js";
import { orderLink, orderLinkQrPng } from "../../orderLink.js";

async function render(doc: PickingListDocument): Promise<{ fileName: string; buffer: Buffer }> {
  const { head } = doc;

  const aoa: (string | number)[][] = [];
  aoa.push([`Picking List — ${head.orderNo}`]);
  aoa.push(["Order No", head.orderNo]);
  aoa.push(["Customer", head.customerCode ?? ""]);
  aoa.push(["Delivery Date", head.deliveryDate ?? ""]);
  aoa.push(["Ship To", head.shipTo ?? ""]);
  aoa.push(["Remark", head.remark ?? ""]);
  aoa.push([]);
  aoa.push([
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
  ]);

  /** The admin allocation-tooltip summary (CR-080 follow-up 2026-12-15):
   *  `{shelf}{box}-{dateCode}{coo} x {qty}` — the date code + COO render
   *  through the dateCodeDisplayTemplate order (`[date_code][coo]` by
   *  default), mirroring 批次 {shelf}{box}-{dc} without the 批次 prefix.
   *  Receiving (dock) sources print `Receiving {batch} x {qty}`. */
  const allocSummary = (a: PickingListAlloc): string => {
    if (a.kind === "lot") {
      const loc = [a.shelfCode ?? "", a.boxId ?? ""].filter(Boolean).join("");
      const dc = [a.dateCode ?? "", a.coo ?? ""].join("");
      return `${loc}-${dc} x ${a.qty}`;
    }
    return `Receiving ${a.receivingBatchNo ?? ""} x ${a.qty}`.trim();
  };

  /** One row per allocation (CR-080 follow-up 2026-12-03): NO line-total
   *  row — after the split every row's qty IS that allocation's qty
   *  (Allocated Qty), Item/Picked stay blank; identity columns repeat. */
  const pushAllocRows = (identity: (string | number)[], line: PickingListLine) => {
    let allocSum = 0;
    for (const a of line.allocs) {
      allocSum += a.qty;
      aoa.push([
        ...identity,
        "",
        a.qty,
        "",
        allocSummary(a),
        a.kind === "lot" ? (a.lotCode ?? "") : "",
        a.kind === "lot" ? [a.coo ?? "", a.cow ?? ""].join(" / ") : "",
      ]);
    }
    if (line.qty > allocSum) {
      aoa.push([...identity, "", "", "", `UNALLOCATED (${line.qty - allocSum})`, "", ""]);
    }
  };

  /** dateCodes=same-row: the whole line collapses into ONE row — the
   *  Allocation cell carries the comma-joined per-allocation summaries
   *  (UNALLOCATED shortfall last); Lot Code / COO-COW join element-aligned. */
  const pushSameRow = (base: (string | number)[], line: PickingListLine) => {
    if (line.allocs.length === 0) {
      aoa.push([...base, "(no allocation)", "", ""]);
      return;
    }
    let allocSum = 0;
    const summary: string[] = [];
    const lotCode: string[] = [];
    const cooCow: string[] = [];
    for (const a of line.allocs) {
      allocSum += a.qty;
      summary.push(allocSummary(a));
      if (a.kind === "lot") {
        lotCode.push(a.lotCode ?? "");
        cooCow.push([a.coo ?? "", a.cow ?? ""].join(" / "));
      } else {
        lotCode.push("");
        cooCow.push("");
      }
    }
    if (line.qty > allocSum) summary.push(`UNALLOCATED (${line.qty - allocSum})`);
    aoa.push([...base, summary.join(", "), lotCode.join(", "), cooCow.join(", ")]);
  };

  const sameRow = doc.dateCodeLayout === "same-row";
  for (const [groupIdx, group] of doc.groups.entries()) {
    for (const line of group.lines) {
      const lineIdentity: (string | number)[] = [
        group.partNo,
        line.orderNo ?? "",
        line.lineNumber ?? "",
        line.custPoNo ?? "",
        line.custPartNo ?? "",
      ];
      const lineQtys: (string | number)[] = [line.qty, line.allocatedQty, line.pickedQty];
      if (sameRow) {
        pushSameRow([...lineIdentity, ...lineQtys], line);
      } else if (line.allocs.length > 0) {
        pushAllocRows(lineIdentity, line);
      } else {
        aoa.push([...lineIdentity, ...lineQtys, "(no allocation)", "", ""]);
      }
    }
    if (groupIdx < doc.groups.length - 1) aoa.push([]); // blank separator between part blocks
  }
  // Generated At sits below the table, not in the header block.
  aoa.push([]);
  aoa.push(["Generated At", doc.generatedAt]);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Picking List");
  for (const row of aoa) {
    ws.addRow(row).eachCell({ includeEmpty: false }, (cell) => {
      if (typeof cell.value === "number") cell.numFmt = "#,##0";
    });
  }
  const colWidths = [
    26, // WCL Item No
    18, // Order No
    8, // Line No
    16, // Cust PO No
    18, // Cust Part No
    10, // Item Qty
    12, // Allocated Qty
    10, // Picked Qty
    32, // Allocation (shelf-box-dccoo x qty)
    12, // Lot Code
    12, // COO / COW
  ];
  colWidths.forEach((w, i) => {
    ws.getColumn(i + 1).width = w;
  });

  // Order-link QR in the header's top-right corner (same as the default
  // renderer). Scanning the QR on the PDA opens this picking order.
  const qrId = wb.addImage({
    base64: (await orderLinkQrPng(orderLink("picking", head.orderId))).toString("base64"),
    extension: "png",
  });
  ws.addImage(qrId, { tl: { col: 9, row: 0 }, ext: { width: 80, height: 80 }, editAs: "oneCell" });
  ws.getCell(7, 1).value = "Scan to open in PDA";

  const buf = Buffer.from(await wb.xlsx.writeBuffer());

  const fileName = `picking-list-${head.orderNo}.xlsx`;
  return { fileName, buffer: buf };
}

registerRenderer("picking-list", { render }, { warehouse: "sz" });
