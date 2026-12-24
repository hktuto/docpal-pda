// Excel workbook parsing for the Custom Print Label upload (owner
// 2026-12-30): .xls (BIFF, code page 950) + .xlsx via SheetJS, feeding the
// same buildCustomLabelResult pipeline as the CSV path. Fixtures are
// generated in-test with SheetJS (same header + row shape as the real
// sample 20261230_WCLITNBTEMP01.xls — 36 columns, serial dates, numeric
// quantity/datecode, "N of M" box sequence, null cells); the real binary
// sample is NOT committed.
import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { isCustomLabelExcelFile, readCustomLabelWorkbook } from "~/utils/customLabelExcel";
import { excelSerialToText, STANDARD_EXPORT_ORDER } from "~/utils/customLabelCsv";

// The owner's new-format header: same column order as the standard export,
// different English names.
const SAMPLE_HEADER = [
  "Scanned Date",
  "Invoice",
  "Part Number",
  "Drawing Number",
  "Quantity",
  "Item Sequence",
  "Box Sequence",
  "CUST_LOTNO",
  "CUST_DATECODE",
  "CUST_DATECODE_2",
  "CustAttribute_4",
  "CustAttribute_5",
  "CustAttribute_6",
  "CustAttribute_7",
  "LOTNO",
  "DATECODE",
  "DATECODE_2",
  "Attribute_04",
  "Attribute_05",
  "Attribute_06",
  "Attribute_07",
  "Attribute_08",
  "Attribute_09",
  "Attribute_10",
  "Attribute_11",
  "Attribute_12",
  "Attribute_13",
  "Attribute_14",
  "Label I",
  "Label II",
  "Label III",
  "Record Date",
  "Flow Name",
  "Record Type",
  "Site_Code",
  "Voided",
];

// Row shape of the real sample row 1: serial dates, numeric quantity /
// datecodes, quoted-comma label strings, mostly-null columns.
function sampleRow(serial = 46380.364340277774): unknown[] {
  const row = new Array(SAMPLE_HEADER.length).fill(null);
  row[0] = serial; // Scanned Date — Excel 1900-system serial
  row[1] = "ME2612-0273"; // Invoice
  row[2] = "KOA+RK73H1ETTP 1002F"; // Part Number
  row[4] = 50000; // Quantity — numeric cell
  row[5] = 39; // Item Sequence
  row[6] = "4 of 10"; // Box Sequence
  row[14] = "2116H201"; // LOTNO
  row[15] = 20261116; // DATECODE — numeric
  row[16] = 2647; // DATECODE_2
  row[26] = "2116H201"; // Attribute_13
  row[28] = "0;ME2612-0273;4;10;1;KOA+RK73H1ETTP 1002F;65;Made In China;"; // Label I
  row[29] = ":RK73H1ETTP1002F::54:X:2116H201:S617:KOA+RK73H1ETTP 1002F::::"; // Label II
  row[31] = 46386.356840277775; // Record Date — serial
  row[32] = "貨倉_實貨KOA"; // Flow Name (code page 950 text)
  row[33] = "TESTING"; // Record Type
  row[34] = "WHHK"; // Site_Code
  return row;
}

function toArrayBuffer(data: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (data instanceof ArrayBuffer) return data;
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}

async function parseWorkbook(rows: unknown[][], bookType: "xlsx" | "xls" = "xlsx") {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([SAMPLE_HEADER, ...rows]), "Sheet1");
  return readCustomLabelWorkbook(toArrayBuffer(XLSX.write(wb, { type: "array", bookType }) as Uint8Array | ArrayBuffer));
}

// Canonical header the sample format parses to: standard order with the
// name-alias exceptions (LOTNO → lot_code, DATECODE_2 → date_code).
const CANONICAL_HEADER = STANDARD_EXPORT_ORDER.map((n) =>
  n === "LOTNO" ? "lot_code" : n === "DATECODE_2" ? "date_code" : n
);

describe("isCustomLabelExcelFile", () => {
  it("accepts .xls/.xlsx in any case, rejects csv/txt", () => {
    expect(isCustomLabelExcelFile("a.xls")).toBe(true);
    expect(isCustomLabelExcelFile("a.XLSX")).toBe(true);
    expect(isCustomLabelExcelFile("a.csv")).toBe(false);
    expect(isCustomLabelExcelFile("a.txt")).toBe(false);
  });
});

describe("readCustomLabelWorkbook (.xlsx)", () => {
  it("parses the sample-format sheet: canonical header, stringified cells, serial dates", async () => {
    const res = await parseWorkbook([sampleRow(), sampleRow(46381.5)]);
    expect(res.errors).toEqual([]);
    expect(res.rows).toHaveLength(2);
    expect(res.header).toEqual([...CANONICAL_HEADER]);
    // Name aliases hit, Excel-only columns keep their (standard) names.
    expect(res.rows[0]).toMatchObject({
      掃描時間: "24/12/2026 08:44:39",
      單號: "ME2612-0273",
      物料號: "KOA+RK73H1ETTP 1002F",
      "Drawing Number": "",
      數量: "50000",
      物品序列: "39",
      箱序列: "4 of 10",
      lot_code: "2116H201",
      DATECODE: "20261116",
      date_code: "2647",
      Attribute_13: "2116H201",
      標籤一: "0;ME2612-0273;4;10;1;KOA+RK73H1ETTP 1002F;65;Made In China;",
      標籤二: ":RK73H1ETTP1002F::54:X:2116H201:S617:KOA+RK73H1ETTP 1002F::::",
      標籤三: "",
      相關日期: "30/12/2026 08:33:51",
      流程: "貨倉_實貨KOA",
      類別: "TESTING",
      Site_Code: "WHHK",
      Voided: "",
    });
  });

  it("serial dates: whole-day serials convert to midnight, out-of-range numbers pass through", async () => {
    const row = sampleRow(46380); // no fractional part
    row[31] = 50; // below the plausible scan-date floor
    const res = await parseWorkbook([row]);
    expect(res.rows[0]["掃描時間"]).toBe("24/12/2026 00:00:00");
    expect(res.rows[0]["相關日期"]).toBe("50");
  });

  it("text timestamps in date columns pass through unchanged (no serial conversion)", async () => {
    const row = sampleRow();
    row[0] = "24/12/2026 08:44:39";
    row[31] = "2026-12-30";
    const res = await parseWorkbook([row]);
    expect(res.rows[0]["掃描時間"]).toBe("24/12/2026 08:44:39");
    expect(res.rows[0]["相關日期"]).toBe("2026-12-30");
  });

  it("renames EVERY header column but keeps the order → positional fallback maps them to the standard names", async () => {
    const renamed = SAMPLE_HEADER.map((_, i) => `Col${String(i).padStart(2, "0")}`);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([renamed, sampleRow()]),
      "Sheet1"
    );
    const bytes = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as Uint8Array | ArrayBuffer;
    const res = await readCustomLabelWorkbook(toArrayBuffer(bytes));
    expect(res.errors).toEqual([]);
    expect(res.header).toEqual([...CANONICAL_HEADER]);
    expect(res.rows[0]).toMatchObject({ 單號: "ME2612-0273", 數量: "50000", 箱序列: "4 of 10" });
  });

  it("a trailing extra column beyond the standard order keeps its raw name", async () => {
    const header = [...SAMPLE_HEADER, "Extra Col"];
    const row = [...sampleRow(), "extra-value"];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([header, row]), "Sheet1");
    const bytes = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as Uint8Array | ArrayBuffer;
    const res = await readCustomLabelWorkbook(toArrayBuffer(bytes));
    expect(res.errors).toEqual([]);
    expect(res.header).toEqual([...CANONICAL_HEADER, "Extra Col"]);
    expect(res.rows[0]["Extra Col"]).toBe("extra-value");
  });

  it("a standard slot already claimed by name is not taken by the positional fallback", async () => {
    // "Invoice" name-matches 單號 at position 0; a gibberish column at
    // position 1 would fall back to std[1] = 單號 — already claimed, so it
    // keeps its raw name and 單號 stays bound to the Invoice column.
    const header = ["Invoice", "Mystery", "Part Number", ...SAMPLE_HEADER.slice(3)];
    const row = ["A1", "mystery-value", "P1", ...sampleRow().slice(3)];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([header, row]), "Sheet1");
    const bytes = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as Uint8Array | ArrayBuffer;
    const res = await readCustomLabelWorkbook(toArrayBuffer(bytes));
    expect(res.header[0]).toBe("單號");
    expect(res.header[1]).toBe("Mystery");
    expect(res.rows[0]).toMatchObject({ 單號: "A1", Mystery: "mystery-value" });
  });

  it("shuffled unknown headers (order AND names differ) → loud missing_columns", async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([["Foo", "Bar"], ["x", "y"]]),
      "Sheet1"
    );
    const bytes = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as Uint8Array | ArrayBuffer;
    const res = await readCustomLabelWorkbook(toArrayBuffer(bytes));
    expect(res.errors.some((e) => e.kind === "missing_columns")).toBe(true);
  });

  it("blank rows in the middle are dropped, 594 data rows all import", async () => {
    const rows: unknown[][] = [];
    for (let i = 0; i < 594; i++) {
      rows.push(i === 300 ? new Array(SAMPLE_HEADER.length).fill(null) : sampleRow(46380 + i / 1000));
    }
    const res = await parseWorkbook(rows);
    expect(res.errors).toEqual([]);
    expect(res.rows).toHaveLength(593);
    expect(new Set(res.rows.map((r) => r["單號"])).size).toBeGreaterThan(0);
  });
});

describe("readCustomLabelWorkbook (.xls legacy BIFF, code page 950)", () => {
  it("round-trips a BIFF8 workbook incl. Big5 text", async () => {
    const res = await parseWorkbook([sampleRow()], "xls");
    expect(res.errors).toEqual([]);
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({
      單號: "ME2612-0273",
      數量: "50000",
      流程: "貨倉_實貨KOA",
      掃描時間: "24/12/2026 08:44:39",
    });
  });
});

describe("excelSerialToText", () => {
  it("converts 1900-system serials deterministically (UTC arithmetic)", () => {
    expect(excelSerialToText(46380.364340277774)).toBe("24/12/2026 08:44:39");
    expect(excelSerialToText(46386.356840277775)).toBe("30/12/2026 08:33:51");
    expect(excelSerialToText(46380)).toBe("24/12/2026 00:00:00");
  });

  it("returns null outside the plausible date range (never crashes the parse)", () => {
    expect(excelSerialToText(0)).toBeNull();
    expect(excelSerialToText(60)).toBeNull();
    expect(excelSerialToText(-5)).toBeNull();
    expect(excelSerialToText(2958466)).toBeNull();
    expect(excelSerialToText(NaN)).toBeNull();
    expect(excelSerialToText(Infinity)).toBeNull();
  });
});

describe("STANDARD_EXPORT_ORDER", () => {
  it("matches the standard export's 36-column order and has unique names", () => {
    expect(STANDARD_EXPORT_ORDER).toHaveLength(36);
    expect(new Set(STANDARD_EXPORT_ORDER).size).toBe(36);
    expect(STANDARD_EXPORT_ORDER[0]).toBe("掃描時間");
    expect(STANDARD_EXPORT_ORDER[1]).toBe("單號");
    expect(STANDARD_EXPORT_ORDER[2]).toBe("物料號");
    expect(STANDARD_EXPORT_ORDER[28]).toBe("標籤一");
    expect(STANDARD_EXPORT_ORDER[31]).toBe("相關日期");
    expect(STANDARD_EXPORT_ORDER[35]).toBe("Voided");
  });
});
