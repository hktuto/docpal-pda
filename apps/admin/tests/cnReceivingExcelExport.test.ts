import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import {
  buildCnReceivingExportAoa,
  cnPutAwayQrPayload,
  cnSupplierFromBatchNo,
  cnWarehouseOfficeName,
} from "~/utils/cnReceivingExcelExport";
import type { CnOrderDetail, CnOrderItemRow } from "~/utils/flowApi";

const require = createRequire(import.meta.url);

function item(partial: Partial<CnOrderItemRow> & Pick<CnOrderItemRow, "id" | "poNo" | "receivedQty">): CnOrderItemRow {
  return {
    receivingInvoiceId: "inv1",
    invoiceNo: "TE20261010-2",
    partNo: "TE-AMP(5205208-1)",
    wclItemNo: null,
    poLine: null,
    lineQty: null,
    scanQty: null,
    putAwayQty: 0,
    ctnNo: "",
    packingListNum: null,
    dateCode: null,
    lotCode: null,
    coo: null,
    cow: null,
    orgId: 2,
    subInventoryCode: null,
    putAwayLocations: [],
    suggestedShelf: null,
    additionalData: null,
    orderData: null,
    ...partial,
  };
}

const DETAIL: CnOrderDetail = {
  order: {
    id: "o1",
    batchNo: "TE20261010-2",
    status: "in_hand",
    deliveryDate: "2026-10-10",
    arrivedAt: null,
    arrivedBy: null,
    arrivedByName: null,
    scannedByNames: "張三",
    orgId: 2,
    dateCode: null,
    createdDate: "2026-10-10T08:00:00Z",
  },
  invoices: [{ id: "inv1", invoiceNo: "TE20261010-2", totalQty: 3200, totalCtn: 4, deliveryDate: "2026-10-10" }],
  items: [
    item({
      id: "i1",
      poNo: "7004951243",
      poLine: "1",
      lineQty: 2400,
      receivedQty: 2400,
      scanQty: 2400,
      ctnNo: "3",
      dateCode: "2641",
      subInventoryCode: "SZ01",
      orderData: { orderNo: "329062100T3", supplier: "TE", receivedOffice: "深圳仓" },
      packingListNum: "329062100T3",
    }),
    item({
      id: "i2",
      poNo: "7004951244",
      poLine: "2",
      lineQty: 800,
      receivedQty: 800,
      scanQty: 800,
      ctnNo: "1",
      dateCode: "2639",
      partNo: "TE-AMP(2-1971793-4)",
      orderData: { orderNo: "319084839T1" },
    }),
  ],
  putAway: null,
  workflow: null,
};

describe("buildCnReceivingExportAoa — round-trip through the parser", () => {
  it("re-reads the generated sheet with the same header fields, items and totals", () => {
    const XLSX = require("xlsx");
    const { aoa, merges } = buildCnReceivingExportAoa(DETAIL, { warehouseCode: "sz" });

    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws["!merges"] = merges;
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;

    const wb2 = XLSX.read(buf);
    const aoa2 = XLSX.utils.sheet_to_json(wb2.Sheets[wb2.SheetNames[0]], { header: 1, defval: "" }) as unknown[][];
    // The generated sheet survives an Excel write/read cycle with its
    // content intact. (It used to be round-tripped through the TE-format
    // parser — that import format was dropped; the export stays a download
    // only, so the assertions check the sheet cells directly.)
    expect(aoa2[0][0]).toBe("收貨確認及付款通知書");
    expect(aoa2[1][8]).toBe("TE20261010-2"); // 編號
    expect(aoa2[3][1]).toBe("深圳倉"); // 收貨辦事處 ← instance warehouseCode (owner rule 2026-12-10)
    expect(aoa2[3][8]).toBe("2026-10-10"); // 收貨日期 (delivery date)
    expect(aoa2[4][1]).toBe("TE"); // 供應商
    expect(aoa2[6][1]).toBe("張三"); // 收貨人 ← scannedByNames
    const headerIdx = aoa2.findIndex((r) => r[0] === "訂單號");
    const rows = aoa2.slice(headerIdx + 1, headerIdx + 3);
    // Column order: 訂單號, 發票號碼, 箱数, 型號(wcl_item_no), 摘要(D/C), 訂單數, 實貨數, 辦事處, 发货項, 備註, 建議貨架.
    expect(aoa2[headerIdx]).toEqual([
      "訂單號", "發票號碼", "箱数", "型號", "摘要(D/C)", "訂單數", "實貨數", "辦事處", "发货项", "備註", "建議貨架",
    ]);
    // 訂單號 carries the PO number, 发货项 carries the order no.
    expect(rows[0][0]).toBe("7004951243");
    expect(rows[0][1]).toBe("TE20261010-2"); // 發票號碼
    expect(rows[0][2]).toBe("3");
    expect(rows[0][3]).toBe("TE-AMP(5205208-1)");
    expect(rows[0][4]).toBe("2641");
    expect(rows[0][5]).toBe(2400); // 訂單數 (lineQty)
    expect(rows[0][6]).toBe(2400); // 實貨數 (scanQty)
    expect(rows[0][7]).toBe("SZ01");
    expect(rows[0][8]).toBe("329062100T3"); // 发货项 = 裝箱單號 (packingListNum, owner 2026-12-10)
    expect(rows[1][0]).toBe("7004951244");
    expect(rows[1][5]).toBe(800);
    expect(rows[1][6]).toBe(800);
    // 合計 row: 箱数 (col 2) and 實貨數 (col 6).
    expect(String(aoa2[headerIdx + 3][0]).startsWith("合计")).toBe(true);
    expect(aoa2[headerIdx + 3][2]).toBe(4);
    expect(aoa2[headerIdx + 3][6]).toBe(3200);
  });

  it("merges the title across A-E and keeps blanks when no jsonb passthrough exists", () => {
    const { aoa, merges } = buildCnReceivingExportAoa({ ...DETAIL, items: [item({ id: "i3", poNo: "P1", receivedQty: 10 })] });
    expect(merges).toEqual([{ s: { r: 0, c: 0 }, e: { r: 0, c: 4 } }]);
    expect(aoa[3][1]).toBe(""); // 收貨辦事處 blank without a warehouseCode option
    expect(aoa[4][1]).toBe("TE"); // 供應商 ← the CN 編號's brand segment (legacy TE20261010-2)
    expect(aoa[6][1]).toBe("張三"); // 收貨人 still the scanned names
  });

  it("falls back to the assignee on the 收貨人 line when nothing is scanned yet", () => {
    const detail: CnOrderDetail = {
      ...DETAIL,
      order: { ...DETAIL.order, scannedByNames: null, assignee: "operator" },
      items: [item({ id: "i3", poNo: "P1", receivedQty: 10 })],
    };
    const { aoa } = buildCnReceivingExportAoa(detail);
    expect(aoa[6][1]).toBe("operator");
  });

  it("writes scan mismatch reasons into 備註 and keeps 型號 = wcl_item_no", () => {
    const { aoa } = buildCnReceivingExportAoa({
      ...DETAIL,
      items: [
        item({
          id: "i1",
          poNo: "P1",
          receivedQty: 0,
          lineQty: 100,
          scanQty: 120,
          scanStatus: "warning",
          scanReason: "qty_mismatch",
          wclItemNo: "WCL/181G",
        }),
        item({
          id: "i2",
          poNo: "P2",
          receivedQty: 0,
          lineQty: 50,
          scanQty: 20,
          scanStatus: "error",
          scanReason: "short_ship",
          scanNote: "缺兩箱",
        }),
      ],
    });
    const headerIdx = aoa.findIndex((r) => r[0] === "訂單號");
    const rows = aoa.slice(headerIdx + 1, headerIdx + 3);
    expect(rows[0][3]).toBe("WCL/181G"); // 型號 = wcl_item_no
    expect(rows[0][9]).toBe("qty_mismatch");
    expect(rows[1][9]).toBe("short_ship / 缺兩箱");
    expect(rows[0][6]).toBe(120); // 實貨數 over-qty
  });

  it("falls back to the matched workflow's payload for the header fields", () => {
    const detail: CnOrderDetail = {
      ...DETAIL,
      order: { ...DETAIL.order, deliveryDate: null },
      items: [item({ id: "i3", poNo: "P1", receivedQty: 10, orderData: null })],
      workflow: {
        supplier: "TE",
        receivedOffice: "深圳仓",
        receiptNo: "RCPT-9",
        invoiceNo: "TE20261010-2",
        receivedDate: "2026-10-12",
      },
    };
    const { aoa } = buildCnReceivingExportAoa(detail);
    expect(aoa[3][1]).toBe(""); // 收貨辦事處 never comes from the workflow — warehouseCode only (owner rule 2026-12-10)
    expect(aoa[3][8]).toBe("2026-10-12"); // 收貨日期 ← workflow.receivedDate (no deliveryDate)
    expect(aoa[4][1]).toBe("TE"); // 供應商 ← workflow
    expect(aoa[5][1]).toBe("TE20261010-2"); // 發票號碼 ← batchNo (CN 編號, owner rule 2026-12-10)
  });

  it("fills the info region: office from warehouseCode, supplier from workflow then the CN 編號 brand, 發票號碼 = batchNo", () => {
    const detail: CnOrderDetail = {
      ...DETAIL,
      order: { ...DETAIL.order, batchNo: "HK-KOA-20261210-03" },
      items: [item({ id: "i9", poNo: "P1", receivedQty: 10, orderData: null })],
      workflow: null,
    };
    const { aoa } = buildCnReceivingExportAoa(detail, { warehouseCode: "hk" });
    expect(aoa[3][1]).toBe("香港倉"); // 收貨辦事處 ← instance warehouseCode
    expect(aoa[4][1]).toBe("KOA"); // 供應商 ← CN 編號 brand segment (no workflow row)
    expect(aoa[5][1]).toBe("HK-KOA-20261210-03"); // 發票號碼 ← batchNo (CN 編號)
    // The workflow supplier wins over the CN 編號 brand.
    const withWf = buildCnReceivingExportAoa({
      ...detail,
      workflow: { supplier: "TE", receivedOffice: null, receiptNo: null, invoiceNo: null, receivedDate: null },
    });
    expect(withWf.aoa[4][1]).toBe("TE");
  });

  it("maps only the three live warehouse codes to office names", () => {
    expect(cnWarehouseOfficeName("sz")).toBe("深圳倉");
    expect(cnWarehouseOfficeName("sh")).toBe("上海倉");
    expect(cnWarehouseOfficeName("hk")).toBe("香港倉");
    expect(cnWarehouseOfficeName("SZ")).toBe("深圳倉"); // case-insensitive like the /config reader
    expect(cnWarehouseOfficeName("cn")).toBe(""); // non-live warehouse → blank
    expect(cnWarehouseOfficeName("")).toBe("");
    expect(cnWarehouseOfficeName(null)).toBe("");
  });

  it("derives the supplier brand from the CN 編號 shapes, never from a truck ref", () => {
    expect(cnSupplierFromBatchNo("HK-TE-20261010-01")).toBe("TE"); // branded upload
    expect(cnSupplierFromBatchNo("SZ-KOA-20261210-2")).toBe("KOA");
    expect(cnSupplierFromBatchNo("TE20261010-2")).toBe("TE"); // legacy shape
    expect(cnSupplierFromBatchNo("HK-CN")).toBe(""); // manifest truck ref
    expect(cnSupplierFromBatchNo("HK-TRUCK1-2")).toBe("");
    expect(cnSupplierFromBatchNo("")).toBe("");
  });

  it("adds a 建議貨架 column with each item's suggestedShelf", () => {
    const { aoa } = buildCnReceivingExportAoa({
      ...DETAIL,
      items: [item({ id: "i1", poNo: "P1", receivedQty: 10, suggestedShelf: "A-01-01" }), item({ id: "i2", poNo: "P2", receivedQty: 5 })],
    });
    const headerRow = aoa.find((r) => r[0] === "訂單號")!;
    expect(headerRow[10]).toBe("建議貨架");
    const i1Row = aoa.find((r) => r[0] === "P1")!;
    expect(i1Row[10]).toBe("A-01-01");
    const i2Row = aoa.find((r) => r[0] === "P2")!;
    expect(i2Row[10]).toBe("");
  });

  it("emits item rows sorted by po_line (numeric-aware, blanks last)", () => {
    const { aoa } = buildCnReceivingExportAoa({
      ...DETAIL,
      items: [
        item({ id: "a", poNo: "PA", receivedQty: 1, poLine: "10" }),
        item({ id: "b", poNo: "PB", receivedQty: 1, poLine: null }),
        item({ id: "c", poNo: "PC", receivedQty: 1, poLine: "9" }),
        item({ id: "d", poNo: "PD", receivedQty: 1, poLine: "1" }),
      ],
    });
    const headerIdx = aoa.findIndex((r) => r[0] === "訂單號");
    const emitted = aoa.slice(headerIdx + 1, headerIdx + 5).map((r) => r[0]);
    expect(emitted).toEqual(["PD", "PC", "PA", "PB"]); // 1, 9, 10, blank
  });
});

describe("cnPutAwayQrPayload", () => {
  it("builds the warehouse://putaway-cn/<taskId> order link when a task exists", () => {
    expect(cnPutAwayQrPayload({ ...DETAIL, putAway: { id: "task-1", status: "pending" } })).toBe(
      "warehouse://putaway-cn/task-1"
    );
  });

  it("returns null when there is no put-away task yet", () => {
    expect(cnPutAwayQrPayload(DETAIL)).toBeNull();
  });
});
