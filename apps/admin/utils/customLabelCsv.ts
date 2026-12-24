// CSV/TXT parsing for the Custom Print Label upload — client-side only, no
// dependency: the file is a plain RFC4180-style export (UTF-8 BOM, CRLF,
// quoted fields) with a Chinese or English header row. Rows are keyed by
// header NAME, never by column index (the upstream export's column set
// varies by supplier). English header names are normalized to the canonical
// Chinese keys at parse time, so downstream code only ever sees one set of
// names; files are single-language (one export format per file), per-column
// aliasing is just the mechanism, not a mixing contract.
//
// Owner 2026-12-23: Excel is gone — uploads are .txt/.csv only, with
// client-side encoding detection (UTF-8 with/without BOM first, GB18030
// fallback covering GBK/Big5) and auto delimiter (tab = txt, comma = csv).
// The parsed rows run through the backend label_print_rules engine
// (POST /admin/custom-label-prints/generate) instead of the retired
// hardcoded converters.

/** Columns the engine itself resolves (canonical Chinese names). Rules
 *  reference these plus any other header column by name. */
export const REQUIRED_LABEL_COLUMNS = ["單號", "物料號", "數量"] as const;

/** English export header name → canonical key. "Quanity" is a tolerated typo
 *  seen for "Quantity" in some exports. Keys are matched case-insensitively
 *  (see the lookup in buildResult), so "invoice", "INVOICE", "LABEL I" etc.
 *  all hit the same alias.
 *
 *  Owner 2026-12-23: kyokuto-style kyokuto headers canon-ize to the shared
 *  rule-expression names (same names as the picking catalog), so rules can
 *  reference them without remembering the CSV spelling: LOTNO → lot_code,
 *  DATECODE_2 → date_code (case-insensitive: "DateCode_2" etc. all hit).
 *  DATECODE (no _2) is NOT mapped and stays verbatim. A header whose columns
 *  canon-ize to the same canonical name fails loudly instead of silently
 *  keeping the first (see "duplicate_canonical" in buildResult). */
const HEADER_ALIASES: Record<string, string> = {
  invoice: "單號",
  "part number": "物料號",
  quantity: "數量",
  quanity: "數量",
  "item sequence": "物品序列",
  "box sequence": "箱序列",
  "label i": "標籤一",
  lotno: "lot_code",
  datecode: "DATECODE",
  datecode_2: "date_code",
};

export interface CustomLabelCsvError {
  /** 1-based physical line of the offending record (blank lines skipped); 0 for file-level errors. */
  line: number;
  /** "column_count" = cell count ≠ header count, row skipped. "empty" = file
   *  has no data rows. "missing_columns" = required label columns absent from
   *  the header (neither Chinese nor English name matched). */
  kind: "column_count" | "empty" | "missing_columns" | "duplicate_canonical";
  expected?: number;
  actual?: number;
  /** Canonical names of the required columns missing from the header. */
  missing?: string[];
  /** "duplicate_canonical": the canonical key two or more header columns
   *  canon-ized to (e.g. two columns both becoming date_code). */
  canonical?: string;
  /** Raw header names of the colliding columns, in column order. */
  duplicates?: string[];
}

export interface CustomLabelCsvResult {
  /** Trimmed non-empty header names, in column order (trailing blank column dropped). */
  header: string[];
  /** One object per data row, keys = header names. */
  rows: Record<string, string>[];
  errors: CustomLabelCsvError[];
}

/** Whether the freshly parsed upload qualifies for the MPQ prefill lookup
 *  (owner revision 2026-12-23): header + rows present and no FATAL error
 *  (duplicate_canonical blocks generate). Non-fatal column_count rows are
 *  fine — the good rows still drive the confirm table; a lookup over the
 *  parsed keys is attempted, and its own catch leaves the inputs empty for
 *  the operator to fill by hand. */
export function shouldPrefillMpq(
  parsed: Pick<CustomLabelCsvResult, "header" | "rows" | "errors">
): boolean {
  return (
    parsed.header.length > 0 &&
    parsed.rows.length > 0 &&
    !parsed.errors.some((e) => e.kind === "duplicate_canonical")
  );
}

/** Split text into records of cells. State machine, so quoted separators,
 *  escaped quotes ("" → ") and newlines inside quotes all stay in one field.
 *  `sep` is the field delimiter ("," for csv, "\t" for txt — see
 *  detectLabelDelimiter). */
function splitRecords(text: string, sep: string): { cells: string[]; line: number }[] {
  const records: { cells: string[]; line: number }[] = [];
  let cells: string[] = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let recLine = 1;

  const endField = () => {
    cells.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    records.push({ cells, line: recLine });
    cells = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "") {
      inQuotes = true;
    } else if (ch === sep) {
      endField();
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRecord();
      line++;
      recLine = line;
    } else {
      field += ch;
    }
  }
  if (cells.length > 0 || field !== "") endRecord();
  return records;
}

export interface CustItemLookupResult {
  orderNo: string;
  /** Echo of the CSV 物料號. */
  wclItemNo: string;
  /** mtl_cross_references.cross_reference_id; null when the lookup chain misses. */
  custItemNumber: string | null;
  /** parts.part_no for wcl_item_no = 物料號; null when no part row. */
  partNo: string | null;
  /** parts.description for wcl_item_no = 物料號; null when no part row. */
  itemDescription: string | null;
  /** parts.moq, else MOQ= in description; null when both miss. */
  moq: number | null;
  /** picking_orders.delivery_date as YYYY-MM-DD; null when the order row misses. */
  deliveryDate: string | null;
}

/** Batch CUST_ITEM_NUMBER + part-description lookup used by the picking
 *  order page (POST /admin/cust-item-lookup — 單號 → customer →
 *  account_number → mtl_cross_references). */
export async function lookupCustItemNumbers(
  lines: { orderNo: string; wclItemNo: string }[]
): Promise<CustItemLookupResult[]> {
  if (lines.length === 0) return [];
  const api = useApi();
  const { results } = await api.post<{ results: CustItemLookupResult[] }>("/admin/cust-item-lookup", { lines });
  return results;
}

// -------------------------------------------------------------------------
// Print archive (owner 2026-12-09) — 存底 per uploaded batch: the order_no
// (單號) is the lock, the content hash is the reuse key. resolve-before-reserve:
// the page asks the backend BEFORE reserving weekly serials (same hash →
// reuse the archived payload; order_no overlap → 409, delete the old record
// first), and archives the built payload before the first print job.
// -------------------------------------------------------------------------

export interface CustomLabelPrintSummary {
  id: string;
  orderNos: string[];
  contentHash: string;
  filename: string | null;
  /** Engine-built batch (v2): the picked 內箱/外箱 rule + template ids; legacy rows are null. */
  innerRuleId: string | null;
  outerRuleId: string | null;
  innerTemplateId: string | null;
  outerTemplateId: string | null;
  serialStart: number;
  labelCount: number;
  createdBy: string;
  createdDate: string;
  lastUpdateDate: string;
}

export interface CustomLabelPrintPayload {
  smalllabel: Record<string, unknown>[];
  boxLabels: Record<string, unknown>[];
}

// ---- Payload v2 (engine flow, owner 2026-12-23) ---------------------------

/** One persisted seq_counters reservation: blocks concatenated in row order
 *  (a row-count-growing edit appends further blocks per key). */
export interface CustomLabelSerials {
  key: string;
  blocks: { start: number; count: number }[];
}

export interface CustomLabelSide {
  ruleId: string;
  templateId: string;
  printParams: Record<string, string>;
  serials: CustomLabelSerials[];
  rendered: Record<string, unknown>[];
}

export interface CustomLabelPayloadV2 {
  version: 2;
  header: string[];
  /** MPQ-chunked row contexts — the cell-edit surface; one row = one label. */
  rows: Record<string, string>[];
  overrides: { partKey: string; mpq: number }[];
  inner: CustomLabelSide | null;
  outer: CustomLabelSide | null;
}

export type CustomLabelAnyPayload = CustomLabelPrintPayload | CustomLabelPayloadV2;

export function isCustomLabelPayloadV2(payload: unknown): payload is CustomLabelPayloadV2 {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as CustomLabelPayloadV2).version === 2 &&
    Array.isArray((payload as CustomLabelPayloadV2).rows)
  );
}

export interface CustomLabelPrintRecord extends CustomLabelPrintSummary {
  payload: CustomLabelAnyPayload;
}

/** POST /admin/custom-label-prints/generate response. */
export interface CustomLabelGenerateResult {
  payload: CustomLabelPayloadV2;
  orderNos: string[];
  labelCount: number;
  serialStart: number;
  filename: string | null;
}

export interface CustomLabelMpqLookupRow {
  partKey: string;
  mpq: number | null;
  moq: number | null;
}

/** MPQ / qty validation failure from POST /generate — {error: code,
 *  detail: {part, row, qty, mpq?}}; the admin shows it in the operator's
 *  language (三語 i18n). */
export interface CustomLabelRowErrorBody {
  error:
    | "mpq_missing"
    | "mpq_not_divisible"
    | "qty_invalid"
    | "item_sequence_missing"
    | "box_sequence_missing"
    | "box_sequence_invalid";
  detail: { part: string; row: number; qty: number; mpq?: number };
}

export function parseCustomLabelRowError(err: unknown): CustomLabelRowErrorBody | null {
  try {
    const body = JSON.parse(err instanceof Error ? err.message : String(err));
    if (
      body &&
      typeof body === "object" &&
      (body.error === "mpq_missing" || body.error === "mpq_not_divisible" || body.error === "qty_invalid" || body.error === "item_sequence_missing" || body.error === "box_sequence_missing" || body.error === "box_sequence_invalid") &&
      body.detail &&
      typeof body.detail.part === "string"
    ) {
      return body as CustomLabelRowErrorBody;
    }
  } catch {
    /* not the structured error body */
  }
  return null;
}

/** Every distinct 單號 in the parsed rows (a truck manifest spans several
 *  orders — ALL of them must be free of older records before a new batch). */
export function extractOrderNos(rows: Record<string, string>[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) {
    const v = (r["單號"] ?? "").trim();
    if (v) seen.add(v);
  }
  return [...seen];
}

/** Deterministic 64-bit FNV-1a (two independent 32-bit lanes) over the
 *  canonical JSON of [header, rows]. crypto.subtle is unavailable on plain
 *  http:// (non-secure context — the console is served over LAN http), and
 *  the hash only has to be stable across uploads, not collision-proof:
 *  same order numbers are locked by the order_no check regardless. */
export function hashCustomLabelRows(header: string[], rows: Record<string, string>[]): string {
  const canonical = JSON.stringify([header, rows]);
  const lanes = [
    [0x811c9dc5, 0x01000193],
    [0xdeadbeef, 0x93d5b3c1],
  ] as const;
  const out: string[] = [];
  for (const [base, prime] of lanes) {
    let h = base >>> 0;
    for (let i = 0; i < canonical.length; i++) {
      h ^= canonical.charCodeAt(i);
      h = Math.imul(h, prime) >>> 0;
    }
    out.push(h.toString(16).padStart(8, "0"));
  }
  return out.join("");
}

/** Text decoding for an uploaded label file (owner 2026-12-23): UTF-8 with
 *  or without BOM first (fatal=true so mojibake never slips through),
 *  GB18030 fallback — covers GBK and most Big5 supplier exports. Pure-ASCII
 *  files decode as utf-8, which is correct (ASCII is a GB18030 subset). */
export function decodeLabelFileBytes(buf: ArrayBuffer): { text: string; encoding: "utf-8" | "gb18030" } {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return { text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, encoding: "utf-8" };
  } catch {
    const text = new TextDecoder("gb18030").decode(buf);
    return { text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, encoding: "gb18030" };
  }
}

export async function readLabelFileText(file: File): Promise<{ text: string; encoding: "utf-8" | "gb18030" }> {
  return decodeLabelFileBytes(await file.arrayBuffer());
}

/** Field delimiter: tab = txt, comma = csv, with a sniff override — when the
 *  header line clearly carries more of the other separator, it wins. */
export function detectLabelDelimiter(fileName: string, text: string): "\t" | "," {
  const nl = text.indexOf("\n");
  const firstLine = nl >= 0 ? text.slice(0, nl) : text;
  const commas = (firstLine.match(/,/g) ?? []).length;
  const tabs = (firstLine.match(/\t/g) ?? []).length;
  if (tabs > commas) return "\t";
  if (commas > 0) return ",";
  return /\.txt$/i.test(fileName) && !/\.csv$/i.test(fileName) ? "\t" : ",";
}

export function parseCustomLabelCsv(text: string, sep: "\t" | "," = ","): CustomLabelCsvResult {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // BOM would poison the first header name
  return buildResult(splitRecords(text, sep));
}

/** A4 grid pagination helper: chunk flat rows into pages of `slotCount`
 *  labels — each page becomes one printingParams entry with the rows in
 *  its items[] (upstream a4-canvas contract). slotCount comes from the
 *  print service runtime endpoint (cache); 12 is the current fallback. */
export function chunkRows<T>(rows: T[], slotCount: number): T[][] {
  const size = Math.max(1, Math.trunc(slotCount));
  const pages: T[][] = [];
  for (let i = 0; i < rows.length; i += size) pages.push(rows.slice(i, i + size));
  return pages;
}

/** Reprint page-range error kinds (1-based, inclusive, both ends
 *  optional = full range). Rendered per kind via i18n — see
 *  admin.pages.customLabelPrints.pageRangeError.* in all three locales. */
export type PageRangeError = "startMin" | "endMax" | "order";

export interface PageRangeResult<T> {
  pages: T[];
  error: PageRangeError | null;
}

/** Validate a 1-based inclusive page range against the real total — the
 *  same error semantics slicePageRange applies (startMin / endMax /
 *  order). null bounds = open end (1 .. total). total <= 0 is never an
 *  error: there is nothing to slice and callers handle empty output
 *  themselves (owner 2026-12-23: the old rangeError passed an empty
 *  array, so any non-empty end wrongly reported endMax). */
export function validatePageRange(
  start: number | null | undefined,
  end: number | null | undefined,
  total: number
): PageRangeError | null {
  if (total <= 0) return null;
  const s = start == null ? 1 : Math.trunc(start);
  const e = end == null ? total : Math.trunc(end);
  if (s < 1) return "startMin";
  if (e > total) return "endMax";
  if (s > e) return "order";
  return null;
}

/** Slice the 1-based inclusive page range [start, end] out of `pages` —
 *  pure output-subset selection for archived-batch reprints (serials and
 *  stored payloads never change). Validates against the REAL page total
 *  via validatePageRange; violations return an empty page set plus the
 *  error kind so the caller can render an inline message; no clamping —
 *  the owner picked explicit errors over silent clamping. */
export function slicePageRange<T>(
  pages: T[],
  start: number | null | undefined,
  end: number | null | undefined
): PageRangeResult<T> {
  const error = validatePageRange(start, end, pages.length);
  if (error) return { pages: [], error };
  const total = pages.length;
  const s = start == null ? 1 : Math.trunc(start);
  const e = end == null ? total : Math.trunc(end);
  return { pages: pages.slice(s - 1, e), error: null };
}

/** Parse a number-input value (string | number | null from Vue) into a
 *  range bound: empty/blank/NaN → null (open bound), otherwise the
 *  integer value. */
export function parsePageBound(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const s = String(value).trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/** Shared pipeline: header normalization → rows keyed by header name →
 *  required-column gate. Used by the CSV text parser (CSV and TXT alike). */
function buildResult(allRecords: { cells: string[]; line: number }[]): CustomLabelCsvResult {
  const records = allRecords.filter((r) => r.cells.some((c) => c.trim() !== ""));
  if (records.length === 0) {
    return { header: [], rows: [], errors: [{ line: 0, kind: "empty" }] };
  }

  // Header → column index. English names are normalized to their canonical
  // key first; empty names (trailing comma) are dropped from the mapping.
  // Two header columns canon-izing to the same canonical name (including two
  // spellings of the same alias, e.g. "datecode_2" + "DateCode_2") are a
  // loud duplicate_canonical error — the first keeps the mapping (rows stay
  // shape-valid) but the upload must not silently ride on one column.
  const headerCells = records[0].cells;
  const header: string[] = [];
  const indexByName = new Map<string, number>();
  const firstRawByName = new Map<string, string>();
  const collisions = new Map<string, string[]>();
  headerCells.forEach((raw, i) => {
    const trimmed = raw.trim();
    const name = HEADER_ALIASES[trimmed.toLowerCase()] ?? trimmed;
    if (!name) return;
    const first = firstRawByName.get(name);
    if (first !== undefined) {
      const cols = collisions.get(name) ?? [first];
      cols.push(trimmed);
      collisions.set(name, cols);
      return;
    }
    firstRawByName.set(name, trimmed);
    indexByName.set(name, i);
    header.push(name);
  });

  const rows: Record<string, string>[] = [];
  const errors: CustomLabelCsvError[] = [];
  for (const [canonical, cols] of collisions) {
    errors.push({ line: 0, kind: "duplicate_canonical", canonical, duplicates: cols });
  }
  for (const rec of records.slice(1)) {
    if (rec.cells.length < headerCells.length) {
      errors.push({
        line: rec.line,
        kind: "column_count",
        expected: headerCells.length,
        actual: rec.cells.length,
      });
      continue;
    }
    const row: Record<string, string> = {};
    for (const name of header) row[name] = rec.cells[indexByName.get(name)!].trim();
    rows.push(row);
  }

  if (rows.length === 0 && errors.length === 0) {
    errors.push({ line: 0, kind: "empty" });
  }

  // Required-column gate: a data-bearing file whose header matches neither
  // the Chinese nor the English names fails loudly instead of printing
  // empty labels downstream.
  const missing = REQUIRED_LABEL_COLUMNS.filter((c) => !indexByName.has(c));
  if (rows.length > 0 && missing.length > 0) {
    errors.push({ line: 0, kind: "missing_columns", missing });
  }

  return { header, rows, errors };
}
