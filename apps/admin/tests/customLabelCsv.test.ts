import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseCustomLabelCsv, parseCustomLabelAoa, REQUIRED_LABEL_COLUMNS, extractOrderNos, hashCustomLabelRows } from "~/utils/customLabelCsv";

// The real upload example committed for the custom-print-label handoff
// (docs/dev-guide-zh/flows/custom-print-label.md §0.1).
const FIXTURE = path.resolve(
  fileURLToPath(import.meta.url),
  "../../../../docs/custom-print-label-example/20261023_PC1.csv"
);

describe("parseCustomLabelCsv", () => {
  it("parses the real upload example: BOM stripped, every row, no errors", () => {
    const res = parseCustomLabelCsv(readFileSync(FIXTURE, "utf8"));
    expect(res.errors).toEqual([]);
    expect(res.header[0]).toBe("掃描時間");
    expect(res.header).toContain("單號");
    expect(res.rows).toHaveLength(178);
    expect(res.rows[0]).toMatchObject({
      單號: "HK2610-0450",
      物料號: "KOA+SG73P2ATTD 4701F",
      數量: "25000",
      LOTNO: "1907Q031",
      DATECODE: "20260907",
    });
    // The raw scanned label string (quoted commas would break a naive split)
    // stays one field.
    expect(res.rows[0]["標籤二"]).toContain(":SG73P2ATTD4701F:");
  });

  it("keeps quoted commas and escaped quotes in one field", () => {
    const res = parseCustomLabelCsv('a,b\n"x,y","he said ""hi"""\n');
    expect(res.header).toEqual(["a", "b"]);
    expect(res.rows).toEqual([{ a: "x,y", b: 'he said "hi"' }]);
  });

  it("handles CRLF and a newline inside quotes", () => {
    const res = parseCustomLabelCsv('a,b\r\n1,"line1\r\nline2"\r\n');
    expect(res.rows).toEqual([{ a: "1", b: "line1\r\nline2" }]);
  });

  it("keys rows by header name, not by index", () => {
    const res = parseCustomLabelCsv("qty,lot\n9,L1\n");
    expect(res.rows[0]).toEqual({ qty: "9", lot: "L1" });
  });

  it("drops blank lines but keeps their line numbers accurate for mismatch errors", () => {
    const res = parseCustomLabelCsv("h1,h2\n1,2\n\nbad\n3,4\n");
    expect(res.rows).toHaveLength(2);
    expect(res.errors).toEqual([
      { line: 4, kind: "column_count", expected: 2, actual: 1 },
      { line: 0, kind: "missing_columns", missing: [...REQUIRED_LABEL_COLUMNS] },
    ]);
  });

  it("trims cells and drops the trailing empty header column", () => {
    const res = parseCustomLabelCsv("a, b, \n 1 ,2,\n");
    expect(res.header).toEqual(["a", "b"]);
    expect(res.rows).toEqual([{ a: "1", b: "2" }]);
  });

  it("reports an empty file instead of a zero-row success", () => {
    const res = parseCustomLabelCsv("﻿");
    expect(res.header).toEqual([]);
    expect(res.rows).toEqual([]);
    expect(res.errors).toEqual([{ line: 0, kind: "empty" }]);
  });

  it("reports empty when only a header row is present", () => {
    const res = parseCustomLabelCsv("a,b\n");
    expect(res.header).toEqual(["a", "b"]);
    expect(res.rows).toEqual([]);
    expect(res.errors).toEqual([{ line: 0, kind: "empty" }]);
  });

  // English export header names → canonical Chinese keys (the file is
  // single-language; aliasing is applied per column). Only the 7 columns
  // the print pipeline consumes have English names — the other ~30 columns
  // keep whatever name the export carries and are unused either way.
  const EN_HEADER: Record<string, string> = {
    單號: "Invoice",
    物料號: "Part Number",
    數量: "Quantity",
    物品序列: "Item Sequence",
    標籤一: "Label I",
  };

  it("accepts the English header row and normalizes it to the canonical Chinese keys", () => {
    const text = readFileSync(FIXTURE, "utf8");
    const lines = text.split("\n");
    lines[0] = lines[0]
      .split(",")
      .map((name) => EN_HEADER[name.trim()] ?? name)
      .join(",");
    const res = parseCustomLabelCsv(lines.join("\n"));
    expect(res.errors).toEqual([]);
    expect(res.header).toContain("單號");
    expect(res.header).toContain("物料號");
    expect(res.header).toContain("標籤一");
    expect(res.rows).toHaveLength(178);
    expect(res.rows[0]).toMatchObject({
      單號: "HK2610-0450",
      物料號: "KOA+SG73P2ATTD 4701F",
      數量: "25000",
      LOTNO: "1907Q031",
      DATECODE: "20260907",
    });
    // Same parse result as the Chinese fixture for the canonical keys.
    const zh = parseCustomLabelCsv(text);
    expect(res.rows.map((r) => [r["單號"], r["物料號"], r["標籤一"]])).toEqual(
      zh.rows.map((r) => [r["單號"], r["物料號"], r["標籤一"]])
    );
  });

  it("tolerates the \"Quanity\" typo for the Quantity column", () => {
    const res = parseCustomLabelCsv(
      "Invoice,Part Number,Quanity,Item Sequence,Label I,LOTNO,DATECODE\nA1,P1,100,1,lbl,L1,DC1\n"
    );
    expect(res.errors).toEqual([]);
    expect(res.rows[0].數量).toBe("100");
  });

  it("matches English aliases case-insensitively", () => {
    const res = parseCustomLabelCsv(
      "INVOICE,part number,QUANTITY,item sequence,LABEL I,lotno,datecode\nA1,P1,100,1,lbl,L1,DC1\n"
    );
    expect(res.errors).toEqual([]);
    expect(res.rows[0]).toMatchObject({ 單號: "A1", 物料號: "P1", 數量: "100", 標籤一: "lbl" });
  });

  it("reports exactly which required columns are missing when neither language matches", () => {
    const res = parseCustomLabelCsv("Invoice,Foo,Bar\nA1,x,y\n");
    expect(res.errors).toEqual([
      {
        line: 0,
        kind: "missing_columns",
        missing: REQUIRED_LABEL_COLUMNS.filter((c) => c !== "單號"),
      },
    ]);
  });
});

describe("parseCustomLabelAoa", () => {
  const HEADER_ZH = ["單號", "物料號", "數量", "物品序列", "標籤一", "LOTNO", "DATECODE"];
  const HEADER_EN = ["Invoice", "Part Number", "Quantity", "Item Sequence", "Label I", "LOTNO", "DATECODE"];

  it("parses a Chinese Excel export identically to the CSV path", () => {
    const res = parseCustomLabelAoa([
      HEADER_ZH,
      ["A1", "P1", 25000, 1, "lbl;1153;", "L1", "20260907"],
      ["A1", "P1", 25000, 2, "lbl;1153;", "L1", "20260907"],
    ]);
    expect(res.errors).toEqual([]);
    expect(res.rows).toHaveLength(2);
    // Numeric cells stringify so downstream Number(...) conversions behave
    // exactly like the CSV path.
    expect(res.rows[0]).toMatchObject({ 單號: "A1", 數量: "25000", DATECODE: "20260907" });
  });

  it("parses an English Excel export through the same header normalization", () => {
    const res = parseCustomLabelAoa([
      HEADER_EN,
      ["A1", "P1", 100, 1, "lbl", "L1", "DC1"],
    ]);
    expect(res.errors).toEqual([]);
    expect(res.rows[0]).toMatchObject({ 單號: "A1", 物料號: "P1", 數量: "100", 標籤一: "lbl" });
  });

  it("reports empty for a sheet with no data rows", () => {
    expect(parseCustomLabelAoa([]).errors).toEqual([{ line: 0, kind: "empty" }]);
    expect(parseCustomLabelAoa([HEADER_EN]).errors).toEqual([{ line: 0, kind: "empty" }]);
  });
});

describe("custom label print archive helpers", () => {
  it("extractOrderNos: distinct 單號, blank-skipping, order-preserving", () => {
    expect(
      extractOrderNos([
        { 單號: "A1", 物料號: "P1" },
        { 單號: "B2", 物料號: "P1" },
        { 單號: "A1", 物料號: "P2" },
        { 單號: "  ", 物料號: "P3" },
      ])
    ).toEqual(["A1", "B2"]);
    expect(extractOrderNos([])).toEqual([]);
  });

  it("hashCustomLabelRows: stable across calls, sensitive to content", () => {
    const rows = [{ 單號: "A1", 數量: "25000" }];
    const h1 = hashCustomLabelRows(["單號", "數量"], rows);
    expect(hashCustomLabelRows(["單號", "數量"], rows)).toBe(h1);
    expect(hashCustomLabelRows(["單號", "數量"], [{ 單號: "A1", 數量: "100" }])).not.toBe(h1);
    expect(hashCustomLabelRows(["單號"], rows)).not.toBe(h1);
    expect(h1).toMatch(/^[0-9a-f]{16}$/);
  });
});
