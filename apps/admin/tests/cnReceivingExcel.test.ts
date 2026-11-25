import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { checkCnDraft, cnDraftToEntry, fillMergedCells, mergeCnPacklistDrafts, parseCnKoaPacklistAoa, parseCnManifestAoa, type CnReceivingDraft } from "~/utils/cnReceivingExcel";

const require = createRequire(import.meta.url);

// The real reference sheet (supporting_doc/cn_receiving/TE20261010-2.xls) —
// read via xlsx here and passed to the parser as a plain AOA.
const FIXTURE = path.resolve(
  fileURLToPath(import.meta.url),
  "../../../../supporting_doc/cn_receiving/TE20261010-2.xls"
);

// Real sheet whose poNo (发货项) column is merged across item groups
// (rows 8-41, 42-43, 44-45 1-based in Excel; the value lives only in the
// top-left cell of each merged range).
const MERGED_FIXTURE = path.resolve(
  fileURLToPath(import.meta.url),
  "../../../../supporting_doc/cn_receiving/TE20261012-1.xls"
);

function fixtureAoa(): unknown[][] {
  const XLSX = require("xlsx");
  const buf = readFileSync(FIXTURE);
  const wb = XLSX.read(buf);
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
}

function fixtureAoaWithMerges(file: string): { aoa: unknown[][]; merges: { s: { r: number; c: number }; e: { r: number; c: number } }[] } {
  const XLSX = require("xlsx");
  const buf = readFileSync(file);
  const wb = XLSX.read(buf);
  const ws = wb.Sheets[wb.SheetNames[0]];
  return {
    aoa: XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" }),
    merges: (ws["!merges"] ?? []) as { s: { r: number; c: number }; e: { r: number; c: number } }[],
  };
}

describe("fillMergedCells", () => {
  it("fills only empty cells inside the range and never overwrites values", () => {
    const aoa = [
      ["A", "X"],
      ["B", ""],
      ["C", "keep"],
    ];
    const filled = fillMergedCells(aoa, [{ s: { r: 0, c: 1 }, e: { r: 2, c: 1 } }]);
    expect(filled.aoa).toEqual([
      ["A", "X"],
      ["B", "X"],
      ["C", "keep"],
    ]);
    expect(filled.filled).toEqual(new Set(["1:1"]));
    // Input untouched.
    expect(aoa[1][1]).toBe("");
  });

  it("is a no-op without merges", () => {
    const aoa = [["A", ""], ["B", ""]];
    expect(fillMergedCells(aoa, undefined).aoa).toEqual(aoa);
    expect(fillMergedCells(aoa, []).aoa).toEqual(aoa);
  });
});

describe("cnDraftToEntry", () => {
  const draft: CnReceivingDraft = {
    uid: 1,
    filename: "收货确认.xls",
    brand: " koa ",
    header: {
      receivedOffice: "上海办事处",
      supplier: "上海兴亚",
      receiptNo: "",
      invoiceNo: "SH-KOA261029K2-2",
      receivedDate: "2026-10-29",
    },
    items: [
      {
        uid: 2,
        index: 1,
        orderNo: "329A12339K2",
        ctnNo: "W5167",
        cartonNo: "1",
        partNo: "KOA+RK73H2BRTTD 4303F",
        dateCode: "",
        qty: "300000",
        weight: "",
        office: "广州办",
        poNo: "SHIP-1",
        remark: "留",
        cartonMerged: true,
      },
    ],
    totals: { carton: 1, qty: 300000 },
    sheetTotals: null,
  };

  it("uppers the brand and applies the poNo/orderNo wire swap", () => {
    const entry = cnDraftToEntry(draft);
    expect(entry.filename).toBe("收货确认.xls");
    expect(entry.brand).toBe("KOA");
    expect(entry.payload.invoiceNo).toBe("SH-KOA261029K2-2");
    const item = (entry.payload.items as Record<string, unknown>[])[0];
    // Wire contract: poNo carries the 訂單號, orderNo the 发货项.
    expect(item.poNo).toBe("329A12339K2");
    expect(item.orderNo).toBe("SHIP-1");
    expect(item.uid).toBeUndefined();
    expect(item.cartonMerged).toBeUndefined();
    expect(item.partNo).toBe("KOA+RK73H2BRTTD 4303F");
  });

  it("omits a blank brand so the server derives it from the parts master", () => {
    const entry = cnDraftToEntry({ ...draft, brand: "  " });
    expect(entry.brand).toBeUndefined();
  });

  it("drops rows with an empty or non-numeric qty from the payload", () => {
    const withBad = structuredClone(draft);
    withBad.items.push(
      { ...structuredClone(draft.items[0]!), uid: 21, index: 2, qty: "" },
      { ...structuredClone(draft.items[0]!), uid: 22, index: 3, qty: "abc" },
      { ...structuredClone(draft.items[0]!), uid: 23, index: 4, qty: "0" }
    );
    const entry = cnDraftToEntry(withBad);
    // Only the valid-qty row survives; the skipped ones stay in the draft.
    expect((entry.payload.items as unknown[]).length).toBe(1);
    expect(withBad.items.length).toBe(4);
  });

  it("manifest draft: one entry, no brand, items regrouped per INVOICE NO with per-group carton counts", () => {
    const item = (invoiceNo: string, uid: number, index: number, qty: string, ctnNo: string, cartonMerged?: boolean) => ({
      uid,
      index,
      orderNo: `PO-${ctnNo}`, // customer PO → wire poNo via the swap
      ctnNo,
      cartonNo: "1",
      ...(cartonMerged ? { cartonMerged: true } : {}),
      partNo: "KOA+RK73H2BRTTD 4303F",
      dateCode: "",
      qty,
      weight: "",
      office: "",
      poNo: "",
      remark: "",
      invoiceNo,
    });
    const manifestDraft: CnReceivingDraft = {
      uid: 1,
      filename: "CSZ00-manifest.xls",
      mode: "manifest",
      brand: "", // ignored — the order number comes from the truck Ref :
      header: { receivedOffice: "北京办", supplier: "", receiptNo: "202611021", invoiceNo: "", receivedDate: "2026-11-02" },
      items: [
        item("INV-A", 2, 1, "100", "C1"),
        item("INV-A", 3, 2, "200", "C2"),
        item("INV-A", 4, 3, "50", "C2", true), // carton continuation — counts once
        item("INV-B", 5, 4, "300", "C3"),
      ],
      totals: { carton: 3, qty: 650 },
      sheetTotals: null,
    };
    const entry = cnDraftToEntry(manifestDraft);
    expect(entry.filename).toBe("CSZ00-manifest.xls");
    expect(entry.mode).toBe("manifest");
    expect(entry.brand).toBeUndefined();
    expect(entry.payload.invoiceNo).toBeUndefined(); // no single 編號 on a truck
    expect(entry.payload.receiptNo).toBe("202611021");
    expect(entry.payload.receivedDate).toBe("2026-11-02");
    const invoices = entry.payload.invoices as {
      invoiceNo: string;
      totalCtn: number;
      items: Record<string, unknown>[];
    }[];
    expect(invoices.map((i) => i.invoiceNo)).toEqual(["INV-A", "INV-B"]);
    expect(invoices[0]!.totalCtn).toBe(2); // C1 + C2 once (the merged row skips)
    expect(invoices[1]!.totalCtn).toBe(1);
    const wire = invoices[0]!.items[0]!;
    expect(wire.poNo).toBe("PO-C1"); // 訂單號 slot carries the customer PO
    expect(wire.orderNo).toBe("");
    expect(wire.invoiceNo).toBeUndefined(); // client-only grouping key — stripped
    expect(wire.uid).toBeUndefined();
    expect(invoices[0]!.items).toHaveLength(3);
    expect(invoices[1]!.items).toHaveLength(1);
  });

  it("packlist draft: one entry, brand kept, items regrouped per Packlist with per-group carton counts", () => {
    const item = (invoiceNo: string, uid: number, index: number, qty: string, ctnNo: string, cartonMerged?: boolean) => ({
      uid,
      index,
      orderNo: `PO-${ctnNo}`, // Cus Po → wire poNo via the swap
      ctnNo,
      cartonNo: "1",
      ...(cartonMerged ? { cartonMerged: true } : {}),
      partNo: "SR732ATTDR300F",
      dateCode: "",
      qty,
      weight: "",
      office: "",
      poNo: "",
      remark: "",
      invoiceNo,
    });
    const packDraft: CnReceivingDraft = {
      uid: 1,
      filename: "KOA-packlist.xlsx",
      mode: "packlist",
      brand: " koa ",
      header: { receivedOffice: "", supplier: "", receiptNo: "", invoiceNo: "", receivedDate: "2026-11-04" },
      items: [
        item("2026032515", 2, 1, "100", "C1"),
        item("2026032515", 3, 2, "200", "C2"),
        item("2026032515", 4, 3, "50", "C2", true), // carton continuation — counts once
        item("2026032545", 5, 4, "300", "C3"),
      ],
      totals: { carton: 3, qty: 650 },
      sheetTotals: null,
    };
    const entry = cnDraftToEntry(packDraft);
    expect(entry.filename).toBe("KOA-packlist.xlsx");
    expect(entry.mode).toBe("packlist");
    expect(entry.brand).toBe("KOA"); // branded order numbering — the packlist keeps it
    expect(entry.payload.invoiceNo).toBeUndefined(); // no single 編號 on a packlist
    expect(entry.payload.receivedDate).toBe("2026-11-04");
    const invoices = entry.payload.invoices as {
      invoiceNo: string;
      totalCtn: number;
      items: Record<string, unknown>[];
    }[];
    expect(invoices.map((i) => i.invoiceNo)).toEqual(["2026032515", "2026032545"]);
    expect(invoices[0]!.totalCtn).toBe(2); // C1 + C2 once (the merged row skips)
    expect(invoices[1]!.totalCtn).toBe(1);
    const wire = invoices[0]!.items[0]!;
    expect(wire.poNo).toBe("PO-C1"); // 訂單號 slot carries the Cus Po
    expect(wire.orderNo).toBe("");
    expect(wire.invoiceNo).toBeUndefined(); // client-only grouping key — stripped
    expect(wire.uid).toBeUndefined();
    expect(invoices[0]!.items).toHaveLength(3);
    expect(invoices[1]!.items).toHaveLength(1);
  });

  it("packlist draft: a blank brand is omitted so the server derives it from the parts master", () => {
    const packDraft: CnReceivingDraft = {
      uid: 1,
      filename: "KOA-packlist.xlsx",
      mode: "packlist",
      brand: "",
      header: { receivedOffice: "", supplier: "", receiptNo: "", invoiceNo: "", receivedDate: "" },
      items: [
        { uid: 2, index: 1, orderNo: "PO-1", ctnNo: "C1", cartonNo: "1", partNo: "P-1", dateCode: "", qty: "100", weight: "", office: "", poNo: "", remark: "", invoiceNo: "2026032515" },
      ],
      totals: { carton: 1, qty: 100 },
      sheetTotals: null,
    };
    const entry = cnDraftToEntry(packDraft);
    expect(entry.mode).toBe("packlist");
    expect(entry.brand).toBeUndefined();
  });

  it("packlist draft: every row needs its Packlist group (no single 編號)", () => {
    const row = (uid: number, index: number, invoiceNo: string) => ({
      uid,
      index,
      orderNo: `PO-${index}`,
      ctnNo: `C${index}`,
      cartonNo: "1",
      partNo: "P-1",
      dateCode: "",
      qty: "100",
      weight: "",
      office: "",
      poNo: "",
      remark: "",
      invoiceNo,
    });
    const packDraft: CnReceivingDraft = {
      uid: 1,
      filename: "KOA-packlist.xlsx",
      mode: "packlist",
      brand: "KOA",
      header: { receivedOffice: "", supplier: "", receiptNo: "", invoiceNo: "", receivedDate: "" },
      items: [row(2, 1, "2026032515"), row(3, 2, "2026032545")],
      totals: { carton: 2, qty: 200 },
      sheetTotals: null,
    };
    expect(checkCnDraft(packDraft, () => true)).toEqual([]);
    const missing = structuredClone(packDraft);
    missing.items[1]!.invoiceNo = " ";
    expect(checkCnDraft(missing, () => true)).toEqual([{ code: "noInvoiceNo", row: 2 }]);
  });

  it("packlist draft: the verify-screen wcl_item_no rides the wire untouched", () => {
    const packDraft: CnReceivingDraft = {
      uid: 1,
      filename: "KOA-packlist.xlsx",
      mode: "packlist",
      brand: "KOA",
      header: { receivedOffice: "", supplier: "", receiptNo: "", invoiceNo: "", receivedDate: "" },
      items: [
        { uid: 2, index: 1, orderNo: "PO-1", ctnNo: "C1", cartonNo: "1", partNo: "RK73B1ETTP103J", wclItemNo: "KOA+RK73B1ETTP 103J", dateCode: "", qty: "100", weight: "", office: "", poNo: "", remark: "", invoiceNo: "2026032515" },
      ],
      totals: { carton: 1, qty: 100 },
      sheetTotals: null,
    };
    const entry = cnDraftToEntry(packDraft);
    const wire = (entry.payload.invoices as { items: Record<string, unknown>[] }[])[0]!.items[0]!;
    expect(wire.wclItemNo).toBe("KOA+RK73B1ETTP 103J");
  });

  it("mergeCnPacklistDrafts: several packlist files fold into ONE draft; mixed batches stay per-file", () => {
    const row = (uid: number, index: number, invoiceNo: string, qty: string) => ({
      uid,
      index,
      orderNo: `PO-${index}`,
      ctnNo: `C${index}`,
      cartonNo: "1",
      partNo: "P-1",
      dateCode: "",
      qty,
      weight: "",
      office: "",
      poNo: "",
      remark: "",
      invoiceNo,
    });
    const pack = (uid: number, filename: string, receivedDate: string, items: ReturnType<typeof row>[], carton: number, qty: number): CnReceivingDraft => ({
      uid,
      filename,
      mode: "packlist",
      brand: "KOA",
      header: { receivedOffice: "", supplier: "", receiptNo: "", invoiceNo: "", receivedDate },
      items,
      totals: { carton, qty },
      sheetTotals: null,
    });
    const a = pack(1, "a.xlsx", "2026-11-04", [row(2, 1, "2026032515", "100")], 1, 100);
    const b = pack(3, "b.xlsx", "", [row(4, 1, "2026032545", "200"), row(5, 2, "2026032515", "50")], 2, 250);
    const merged = mergeCnPacklistDrafts([a, b]);
    expect(merged).not.toBeNull();
    expect(merged!.filename).toBe("a.xlsx + b.xlsx");
    expect(merged!.header.receivedDate).toBe("2026-11-04"); // first non-empty wins
    expect(merged!.items.map((i) => [i.uid, i.index, i.invoiceNo, i.qty])).toEqual([
      [2, 1, "2026032515", "100"],
      [4, 2, "2026032545", "200"],
      [5, 3, "2026032515", "50"], // same Packlist across files folds into one group
    ]);
    expect(merged!.totals).toEqual({ carton: 3, qty: 350 });

    // A TE sheet in the batch → nothing merges (per-file stays).
    const te: CnReceivingDraft = { ...structuredClone(a), mode: undefined };
    expect(mergeCnPacklistDrafts([te, b])).toBeNull();
    // A single packlist file → nothing to merge.
    expect(mergeCnPacklistDrafts([a])).toBeNull();
  });

  it("manifest draft: invalid-qty rows are dropped from their invoice group", () => {
    const manifestDraft: CnReceivingDraft = {
      uid: 1,
      filename: "m.xls",
      mode: "manifest",
      brand: "",
      header: { receivedOffice: "", supplier: "", receiptNo: "R1", invoiceNo: "", receivedDate: "" },
      items: [
        { uid: 2, index: 1, orderNo: "PO-1", ctnNo: "C1", cartonNo: "1", partNo: "P-1", dateCode: "", qty: "100", weight: "", office: "", poNo: "", remark: "", invoiceNo: "INV-A" },
        { uid: 3, index: 2, orderNo: "PO-2", ctnNo: "C2", cartonNo: "1", partNo: "P-1", dateCode: "", qty: "abc", weight: "", office: "", poNo: "", remark: "", invoiceNo: "INV-A" },
      ],
      totals: { carton: 2, qty: 100 },
      sheetTotals: null,
    };
    const entry = cnDraftToEntry(manifestDraft);
    const invoices = entry.payload.invoices as { invoiceNo: string; items: unknown[] }[];
    expect(invoices).toHaveLength(1);
    expect(invoices[0]!.items).toHaveLength(1);
  });
});

describe("checkCnDraft", () => {
  const draft: CnReceivingDraft = {
    uid: 1,
    filename: "f.xls",
    brand: "KOA",
    header: { receivedOffice: "", supplier: "S", receiptNo: "", invoiceNo: "NO-1", receivedDate: "2026-10-29" },
    items: [
      { uid: 1, index: 1, orderNo: "329A1", ctnNo: "W1", cartonNo: "1", partNo: "P-1", dateCode: "", qty: "100", weight: "", office: "", poNo: "", remark: "" },
      { uid: 2, index: 2, orderNo: "329A1", ctnNo: "W2", cartonNo: "1", partNo: "P-1", dateCode: "", qty: "50", weight: "", office: "", poNo: "", remark: "" },
    ],
    totals: { carton: 2, qty: 150 },
    sheetTotals: null,
  };

  it("passes a clean draft", () => {
    expect(checkCnDraft(draft, () => true)).toEqual([]);
  });

  it("flags bad qty rows, missing 訂單號/型號, unknown parts (deduped) and a missing 編號", () => {
    const bad = structuredClone(draft);
    bad.header.invoiceNo = "";
    bad.items[1]!.qty = "1.5";
    bad.items.push({ uid: 3, index: 3, orderNo: "", ctnNo: "", cartonNo: "", partNo: "", dateCode: "", qty: "0", weight: "", office: "", poNo: "", remark: "" });
    const issues = checkCnDraft(bad, (k) => k !== "P-Z");
    expect(issues).toContainEqual({ code: "noInvoiceNo" });
    expect(issues).toContainEqual({ code: "invalidQty", row: 2 });
    expect(issues).toContainEqual({ code: "noOrderNo", row: 3 });
    expect(issues).toContainEqual({ code: "noPartNo", row: 3 });
  });

  it("reports an ambiguous part key once, distinct from not-found", () => {
    const withAmb = structuredClone(draft);
    withAmb.items.push({ ...withAmb.items[0]!, uid: 11, index: 11, partNo: "P-AMB" });
    withAmb.items.push({ ...withAmb.items[0]!, uid: 12, index: 12, partNo: "P-AMB" });
    const issues = checkCnDraft(withAmb, (k) => (k === "P-AMB" ? "ambiguous" : k !== "P-Z"));
    expect(issues.filter((i) => i.code === "ambiguousPart")).toEqual([
      { code: "ambiguousPart", row: 11, partNo: "P-AMB" },
    ]);
    expect(issues.some((i) => i.code === "unknownPart")).toBe(false);
  });

  it("reports an unknown part key once with the row and key", () => {
    const withUnknown = structuredClone(draft);
    withUnknown.items.push({ ...withUnknown.items[0]!, uid: 9, index: 9, partNo: "P-Z" });
    withUnknown.items.push({ ...withUnknown.items[0]!, uid: 10, index: 10, partNo: "P-Z" });
    const issues = checkCnDraft(withUnknown, (k) => k !== "P-Z");
    expect(issues.filter((i) => i.code === "unknownPart")).toEqual([
      { code: "unknownPart", row: 9, partNo: "P-Z" },
    ]);
  });

  it("manifest draft: no 編號 header required, but every row needs its INVOICE NO", () => {
    const manifestDraft: CnReceivingDraft = {
      ...structuredClone(draft),
      mode: "manifest",
      header: { receivedOffice: "", supplier: "", receiptNo: "R1", invoiceNo: "", receivedDate: "" },
      items: draft.items.map((i, n) => ({ ...i, uid: n + 1, invoiceNo: "INV-A" })),
    };
    // Header invoiceNo is blank — fine for a manifest; rows carry it instead.
    expect(checkCnDraft(manifestDraft, () => true)).toEqual([]);
    const missingGroup = structuredClone(manifestDraft);
    missingGroup.items[1]!.invoiceNo = " ";
    const issues = checkCnDraft(missingGroup, () => true);
    expect(issues).toEqual([{ code: "noInvoiceNo", row: 2 }]);
  });
});

// --- truck manifest (車單) format ----------------------------------------------

const MANIFEST_FIXTURE = path.resolve(
  fileURLToPath(import.meta.url),
  "../../../../supporting_doc/cn_receiving/CSZ00-manifest-20261102.xls"
);

function manifestAoa(): unknown[][] {
  const XLSX = require("xlsx");
  const wb = XLSX.read(readFileSync(MANIFEST_FIXTURE));
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
}

describe("parseCnManifestAoa — CSZ00-manifest-20261102.xls", () => {
  const results = parseCnManifestAoa(manifestAoa());

  it("splits the truck into one payload per INVOICE NO (multi-brand)", () => {
    expect(results).toHaveLength(34);
    expect(new Set(results.map((r) => r.invoiceNo)).size).toBe(34);
    // Date :/Ref : label rows → header fields on every group.
    expect(results[0]!.receivedDate).toBe("2026-11-02"); // serial 46328
    expect(results[0]!.receiptNo).toBe("202611021");
    // The trailing packing-material rows (9紙板/1合成板/6膠板) and the
    // invoice-less "34-36 NIL" reserved-carton row are not items.
    const items = results.flatMap((r) => r.items);
    expect(items).toHaveLength(257);
    expect(items.every((i) => i.qty !== "0")).toBe(true);
    expect(items.some((i) => i.partNo === "NIL")).toBe(false);
    // Σ qty matches the raw sheet column; Σ carton is 181 numbered cartons
    // + carton 25 counted in BOTH invoices it physically spans (documented
    // shortcut).
    expect(results.reduce((s, r) => s + r.totals.qty, 0)).toBe(5078080);
    expect(results.reduce((s, r) => s + r.totals.carton, 0)).toBe(182);
    expect(results.every((r) => r.sheetTotals === null)).toBe(true);
  });

  it("maps the first item row to the standard fields", () => {
    const bj = results[0]!;
    expect(bj.invoiceNo).toBe("BJ-26100009");
    expect(bj.receivedOffice).toBe("北京办");
    expect(bj.items).toHaveLength(1);
    expect(bj.items[0]).toEqual({
      index: 1,
      orderNo: "349022359", // customer PO — ships as wire poNo via the swap
      ctnNo: "1",
      cartonNo: "1",
      partNo: "", // OURP/NO. is a wcl_item_no — ships on wclItemNo now
      wclItemNo: "ABLIC/S-1170B25UC-OTKTFU",
      dateCode: "",
      qty: "34000",
      weight: "6.5",
      office: "北京办",
      poNo: "",
      remark: "",
      invoiceNo: "BJ-26100009", // stamped per row for the whole-truck draft
    });
  });

  it("stamps every item with its INVOICE NO group", () => {
    for (const r of results) {
      expect(r.items.every((i) => i.invoiceNo === r.invoiceNo)).toBe(true);
    }
  });

  it("carries a blank C/No. down and merge-marks the continuation rows", () => {
    const koa = results.find((r) => r.invoiceNo === "SZ-26100274")!;
    expect(koa.items).toHaveLength(7); // carton 5: 1 numbered row + 6 blank-C/No. rows
    expect(koa.items.map((i) => i.ctnNo)).toEqual(Array(7).fill("5"));
    expect(koa.items[0]!.cartonMerged).toBeUndefined();
    expect(koa.items.slice(1).every((i) => i.cartonMerged === true)).toBe(true);
    expect(koa.totals).toEqual({ carton: 1, qty: 260000 });
    // 12 sample rows (invoice MS0-4647) share carton 38 with PO SZ-ELLA.
    const samples = results.find((r) => r.invoiceNo === "MS0-4647")!;
    expect(samples.items).toHaveLength(12);
    expect(samples.totals.carton).toBe(1);
    expect(samples.items.every((i) => i.orderNo === "SZ-ELLA")).toBe(true);
  });

  it("takes the unlabeled trailing column as remark", () => {
    const ncc = results.find((r) => r.invoiceNo === "GZ-26100258")!;
    expect(ncc.receivedOffice).toBe("广州意堡");
    expect(ncc.items).toHaveLength(5);
    expect(ncc.items.every((i) => i.remark === "帶GR")).toBe(true);
  });

  it("passes the upload gate when every part is known", () => {
    for (const r of results) {
      const draft: CnReceivingDraft = {
        uid: 1,
        filename: "m.xls",
        brand: "",
        header: {
          receivedOffice: r.receivedOffice,
          supplier: r.supplier,
          receiptNo: r.receiptNo,
          invoiceNo: r.invoiceNo,
          receivedDate: r.receivedDate,
        },
        items: r.items.map((i, n) => ({ ...i, uid: n })),
        totals: r.totals,
        sheetTotals: r.sheetTotals,
      };
      expect(checkCnDraft(draft, () => true)).toEqual([]);
    }
  });

  it("leaves the packlist parser cold on a manifest sheet", () => {
    expect(parseCnKoaPacklistAoa(manifestAoa())).toHaveLength(0);
    expect(parseCnManifestAoa(fixtureAoa())).toHaveLength(0);
  });
});

// --- KOA Packlist format (spec
// docs/superpowers/specs/2026-11-24-receiving-cn-koa-packlist-upload-design.md)

const KOA_FIXTURE = path.resolve(
  fileURLToPath(import.meta.url),
  "../../../../supporting_doc/cn_receiving/KOA-packlist-20261105.xlsx"
);

function koaAoa(): unknown[][] {
  const XLSX = require("xlsx");
  const wb = XLSX.read(readFileSync(KOA_FIXTURE));
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
}

describe("parseCnKoaPacklistAoa — KOA-packlist-20261105.xlsx", () => {
  const results = parseCnKoaPacklistAoa(koaAoa());

  it("splits the file into one payload per Packlist (13 groups)", () => {
    expect(results).toHaveLength(13);
    expect(new Set(results.map((r) => r.invoiceNo)).size).toBe(13);
    expect(results[0]!.invoiceNo).toBe("2026032515");
    // Ship Date serial 46330 → the group's first valid date (Sched Date P is
    // a different column — not parsed).
    expect(results[0]!.receivedDate).toBe("2026-11-04");
    expect(results[1]!.receivedDate).toBe("2026-11-04");
    // The trailing `430箱` carton-summary row carries no Packlist → skipped.
    const items = results.flatMap((r) => r.items);
    expect(items).toHaveLength(536);
    expect(items.every((i) => i.invoiceNo !== "")).toBe(true);
  });

  it("maps the first item row to the standard fields", () => {
    const g = results[0]!;
    expect(g.items).toHaveLength(9);
    expect(g.items[0]).toEqual({
      index: 1,
      orderNo: "339A08365K2", // Cus Po → wire poNo via the swap
      ctnNo: "8500",
      cartonNo: "1",
      partNo: "SR732ATTDR300F", // MPN column
      wclItemNo: "KOA/SR732ATTD R300F", // Cus Item column
      dateCode: "",
      qty: "300000",
      weight: "1.3620", // Net Weight (KG)
      office: "",
      poNo: "",
      remark: "",
      invoiceNo: "2026032515",
    });
    expect(g.totals).toEqual({ carton: 3, qty: 894000 });
  });

  it("counts each distinct carton once per Packlist (merge-marked repeats)", () => {
    // Packlist 2026032545: 45 rows over 44 cartons — one carton repeated.
    const g = results.find((r) => r.invoiceNo === "2026032545")!;
    expect(g.items).toHaveLength(45);
    expect(g.items.filter((i) => i.cartonMerged === true)).toHaveLength(1);
    expect(g.totals.carton).toBe(44);
    // Whole file: the Σ distinct cartons equals the sheet's trailing `430箱`.
    expect(results.reduce((s, r) => s + r.totals.carton, 0)).toBe(430);
    expect(results.reduce((s, r) => s + r.totals.qty, 0)).toBe(149464000);
    expect(results.every((r) => r.sheetTotals === null)).toBe(true);
  });

  it("leaves the manifest parser cold on a KOA packlist sheet", () => {
    expect(parseCnManifestAoa(koaAoa())).toHaveLength(0);
  });
});
