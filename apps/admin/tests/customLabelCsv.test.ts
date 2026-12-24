import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  parseCustomLabelCsv,
  detectLabelDelimiter,
  chunkRows,
  isCustomLabelPayloadV2,
  parseCustomLabelRowError,
  shouldPrefillMpq,
  REQUIRED_LABEL_COLUMNS,
  extractOrderNos,
  hashCustomLabelRows,
  type CustomLabelPayloadV2,
} from "~/utils/customLabelCsv";
import { decodeLabelFileBytes } from "~/utils/customLabelCsv";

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
      lot_code: "1907Q031",
      DATECODE: "20260907",
    });
    // The raw scanned label string (quoted commas would break a naive split)
    // stays one field.
    expect(res.rows[0]["標籤二"]).toContain(":SG73P2ATTD4701F:");
  });

  // Owner 2026-12-23: kyokuto headers canon-ize to the shared rule-expression
  // names — LOTNO → lot_code, DATECODE_2 → date_code (case-insensitive);
  // DATECODE (no _2) stays verbatim. No collision in the real fixture: it
  // carries both DATECODE and DATECODE_2 side by side.
  it("canon-izes LOTNO → lot_code and DATECODE_2 → date_code, keeping DATECODE verbatim", () => {
    const res = parseCustomLabelCsv(
      "單號,物料號,數量,LOTNO,DATECODE,DATECODE_2\nA1,P1,100,L1,DC1,DC2\n"
    );
    expect(res.errors).toEqual([]);
    expect(res.header).toContain("lot_code");
    expect(res.header).toContain("DATECODE");
    expect(res.header).toContain("date_code");
    expect(res.rows[0]).toMatchObject({ lot_code: "L1", DATECODE: "DC1", date_code: "DC2" });
  });

  it("matches the new aliases case-insensitively (DateCode_2, LotNo)", () => {
    const res = parseCustomLabelCsv(
      "單號,物料號,數量,LotNo,DateCode_2\nA1,P1,100,L1,DC2\n"
    );
    expect(res.errors).toEqual([]);
    expect(res.rows[0]).toMatchObject({ lot_code: "L1", date_code: "DC2" });
  });

  it("reports duplicate_canonical when two columns canon-ize to the same key", () => {
    const res = parseCustomLabelCsv(
      "單號,物料號,數量,LOTNO,LotNo\nA1,P1,100,L1,L2\n"
    );
    expect(res.errors).toEqual([
      { line: 0, kind: "duplicate_canonical", canonical: "lot_code", duplicates: ["LOTNO", "LotNo"] },
    ]);
    // Rows stay shape-valid (first column keeps the mapping) — the page
    // blocks generate on the error instead.
    expect(res.rows[0]).toMatchObject({ lot_code: "L1" });
  });

  it("reports duplicate_canonical across alias spellings of date_code", () => {
    const res = parseCustomLabelCsv(
      "單號,物料號,數量,DATECODE_2,DateCode_2\nA1,P1,100,D1,D2\n"
    );
    expect(res.errors).toEqual([
      { line: 0, kind: "duplicate_canonical", canonical: "date_code", duplicates: ["DATECODE_2", "DateCode_2"] },
    ]);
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
      lot_code: "1907Q031",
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
      "INVOICE,part number,QUANTITY,item sequence,LABEL I,lotno,datecode,datecode_2\nA1,P1,100,1,lbl,L1,DC1,DC2\n"
    );
    expect(res.errors).toEqual([]);
    expect(res.rows[0]).toMatchObject({
      單號: "A1",
      物料號: "P1",
      數量: "100",
      標籤一: "lbl",
      lot_code: "L1",
      DATECODE: "DC1",
      date_code: "DC2",
    });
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

describe("TXT delimiter + A4 pagination helpers", () => {
  it("detectLabelDelimiter: tab = txt, comma = csv, sniff overrides the extension", () => {
    expect(detectLabelDelimiter("a.txt", "a\tb\n1\t2\n")).toBe("\t");
    expect(detectLabelDelimiter("a.csv", "a,b\n1,2\n")).toBe(",");
    // Clear majority of the other separator wins over the extension.
    expect(detectLabelDelimiter("a.csv", "a\tb\n1\t2\n")).toBe("\t");
    expect(detectLabelDelimiter("a.txt", "a,b\n1,2\n")).toBe(",");
    // No separator signal at all → extension decides.
    expect(detectLabelDelimiter("a.txt", "ab\n12\n")).toBe("\t");
    expect(detectLabelDelimiter("a.csv", "ab\n12\n")).toBe(",");
  });

  it("chunkRows: pages of slotCount with a shorter tail", () => {
    expect(chunkRows([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkRows<number>([], 12)).toEqual([]);
    expect(chunkRows([1], 0)).toEqual([[1]]); // slotCount guard ≥ 1
  });
});

describe("payload v2 guard", () => {
  it("isCustomLabelPayloadV2: version 2 + rows array only", () => {
    const v2: CustomLabelPayloadV2 = {
      version: 2,
      header: ["單號"],
      rows: [{ 單號: "A1" }],
      overrides: [],
      inner: null,
      outer: null,
    };
    expect(isCustomLabelPayloadV2(v2)).toBe(true);
    expect(isCustomLabelPayloadV2({ smalllabel: [], boxLabels: [] })).toBe(false);
    expect(isCustomLabelPayloadV2({ version: 2, rows: "no" })).toBe(false);
  });
});

describe("parseCustomLabelRowError", () => {
  it("parses the structured 400 body and ignores other errors", () => {
    const body = { error: "mpq_not_divisible", detail: { part: "P1", row: 3, qty: 750, mpq: 500 } };
    expect(parseCustomLabelRowError(new Error(JSON.stringify(body)))).toEqual(body);
    expect(parseCustomLabelRowError(new Error("plain failure"))).toBeNull();
    expect(parseCustomLabelRowError({ error: "other" })).toBeNull();
  });
});

describe("decodeLabelFileBytes (encoding detection)", () => {
  const te = new TextEncoder();

  it("decodes UTF-8 with and without BOM", () => {
    const noBom = te.encode("單號,物料號\nA1,P1\n");
    expect(decodeLabelFileBytes(noBom.buffer as ArrayBuffer)).toEqual({
      text: "單號,物料號\nA1,P1\n",
      encoding: "utf-8",
    });
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...noBom]);
    expect(decodeLabelFileBytes(withBom.buffer as ArrayBuffer)).toEqual({
      text: "單號,物料號\nA1,P1\n",
      encoding: "utf-8",
    });
  });

  it("falls back to GB18030 for GBK-encoded Chinese (no mojibake)", () => {
    // "單號,物料號\n" in GBK: 86CE CC96 2C CEEF C1CF CC96 0A
    const gbk = new Uint8Array([0x86, 0xce, 0xcc, 0x96, 0x2c, 0xce, 0xef, 0xc1, 0xcf, 0xcc, 0x96, 0x0a]);
    const res = decodeLabelFileBytes(gbk.buffer as ArrayBuffer);
    expect(res.encoding).toBe("gb18030");
    expect(res.text).toBe("單號,物料號\n");
  });

  it("treats invalid-UTF8-but-valid-GB18030 bytes as gb18030", () => {
    // 0x81 0x40 is a two-byte GB18030 sequence (U+0080 area char), invalid UTF-8.
    const bytes = new Uint8Array([0x81, 0x40, 0x0a]);
    const res = decodeLabelFileBytes(bytes.buffer as ArrayBuffer);
    expect(res.encoding).toBe("gb18030");
  });

  it("pure ASCII decodes as utf-8 (ASCII is a GB18030 subset)", () => {
    const ascii = te.encode("INVOICE,PART NUMBER\nA1,P1\n");
    expect(decodeLabelFileBytes(ascii.buffer as ArrayBuffer).encoding).toBe("utf-8");
  });
});

// MPQ prefill trigger (owner revision 2026-12-23): the upload handler must
// call the /mpq-lookup prefill after a parse success — header/rows present,
// no fatal duplicate_canonical. Non-fatal column_count rows are fine (the
// good rows still drive the confirm table); the lookup's own catch leaves
// the inputs empty for the operator to fill by hand.
describe("shouldPrefillMpq", () => {
  it("true for a clean parse", () => {
    const res = parseCustomLabelCsv("單號,物料號,數量\nHK1,P1,100\n");
    expect(shouldPrefillMpq(res)).toBe(true);
  });

  it("false with a fatal duplicate_canonical error (generate blocked)", () => {
    // Two columns canon-izing to the same canonical key (LOTNO + lot_code
    // → lot_code): a loud fatal error even though rows stay shape-valid.
    const res = parseCustomLabelCsv("單號,物料號,數量,LOTNO,lot_code\nHK1,P1,100,L1,L1\n");
    expect(res.errors.some((e) => e.kind === "duplicate_canonical")).toBe(true);
    expect(res.rows.length).toBe(1);
    expect(shouldPrefillMpq(res)).toBe(false);
  });

  it("true with non-fatal column_count errors alongside good rows", () => {
    const res = parseCustomLabelCsv("單號,物料號,數量\nHK1\nHK2,P2,200\n");
    expect(res.errors.some((e) => e.kind === "column_count")).toBe(true);
    expect(res.rows.length).toBe(1);
    expect(shouldPrefillMpq(res)).toBe(true);
  });

  it("false when there are no rows (empty file)", () => {
    const res = parseCustomLabelCsv("單號,物料號,數量\n");
    expect(res.rows.length).toBe(0);
    expect(shouldPrefillMpq(res)).toBe(false);
  });
});
