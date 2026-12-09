// CSV parsing for the Custom Print Label upload — client-side only, no
// dependency: the file is a plain RFC4180-style export (UTF-8 BOM, CRLF,
// quoted fields) with a Chinese or English header row. Rows are keyed by
// header NAME, never by column index (the upstream export's column set
// varies by supplier). English header names are normalized to the canonical
// Chinese keys at parse time, so downstream code only ever sees one set of
// names; files are single-language (one export format per file), per-column
// aliasing is just the mechanism, not a mixing contract.

/** Columns the print pipeline actually consumes (canonical Chinese names).
 *  The export carries ~30 more columns that are parsed but unused. */
export const REQUIRED_LABEL_COLUMNS = ["單號", "物料號", "數量", "物品序列", "標籤一", "LOTNO", "DATECODE"] as const;

/** English export header name → canonical Chinese key. LOTNO and DATECODE
 *  spelled the same in both languages, but exports case them variably, so
 *  they alias to themselves. "Quanity" is a tolerated typo seen for
 *  "Quantity" in some exports. Keys are matched case-insensitively (see the
 *  lookup in buildResult), so "invoice", "INVOICE", "LABEL I" etc. all hit
 *  the same alias. */
const HEADER_ALIASES: Record<string, string> = {
  invoice: "單號",
  "part number": "物料號",
  quantity: "數量",
  quanity: "數量",
  "item sequence": "物品序列",
  "label i": "標籤一",
  lotno: "LOTNO",
  datecode: "DATECODE",
};

export interface CustomLabelCsvError {
  /** 1-based physical line of the offending record (blank lines skipped); 0 for file-level errors. */
  line: number;
  /** "column_count" = cell count ≠ header count, row skipped. "empty" = file
   *  has no data rows. "missing_columns" = required label columns absent from
   *  the header (neither Chinese nor English name matched). */
  kind: "column_count" | "empty" | "missing_columns";
  expected?: number;
  actual?: number;
  /** Canonical names of the required columns missing from the header. */
  missing?: string[];
}

export interface CustomLabelCsvResult {
  /** Trimmed non-empty header names, in column order (trailing blank column dropped). */
  header: string[];
  /** One object per data row, keys = header names. */
  rows: Record<string, string>[];
  errors: CustomLabelCsvError[];
}

/** Split text into records of cells. State machine, so quoted commas, escaped
 *  quotes ("" → ") and newlines inside quotes all stay in one field. */
function splitRecords(text: string): { cells: string[]; line: number }[] {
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
    } else if (ch === ",") {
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

/** Batch CUST_ITEM_NUMBER + part-description lookup (POST
 *  /admin/cust-item-lookup): 單號 → picking_orders.customer_code →
 *  customer_accounts.account_number → mtl_cross_references.cross_reference_id;
 *  物料號 → parts.description. Results echo the input lines in order. */
export async function lookupCustItemNumbers(csvData: Record<string, string>[]): Promise<CustItemLookupResult[]> {
  if (csvData.length === 0) return [];
  const api = useApi();
  const lines = csvData.map((row) => ({
    orderNo: row["單號"] ?? "",
    wclItemNo: row["物料號"] ?? "",
  }));
  console.log("lines", lines)
  const { results } = await api.post<{ results: CustItemLookupResult[] }>("/admin/cust-item-lookup", { lines });
  console.log("lookupCustItemNumbers", results)
  return results;
}

/** Reserve `count` serials from a keyed backend sequence (POST
 *  /admin/sequences/next — plan docs/superpowers/plans/2026-11-12-seq-counters.md).
 *  Returns the first serial of the contiguous block; labels use
 *  start … start+count−1. The caller formats (6-digit zero-pad for REEL NO);
 *  the counter resets itself per its schedule (custom_label_weekly_serial =
 *  every Monday). */
export async function nextSeqValues(key: string, count: number): Promise<number> {
  const api = useApi();
  const { start } = await api.post<{ key: string; start: number; count: number }>(
    "/admin/sequences/next",
    { key, count }
  );
  return start;
}

/** DocPal cust_part_no per (orderNo, wclItemNo) — the rohs-7 box label's
 *  item partNumber. Backend proxy POST /admin/cust-part-refs (DocPal oracle
 *  order-item-refs); fail-soft, missing = null → printed empty. */
export interface CustPartRefResult {
  orderNo: string;
  wclItemNo: string;
  custPartNo: string | null;
}

export async function lookupCustPartNos(csvData: Record<string, string>[]): Promise<CustPartRefResult[]> {
  const pairs = new Set(csvData.map((r) => `${r["單號"] ?? ""}|${r["物料號"] ?? ""}`));
  if (pairs.size === 0) return [];
  const api = useApi();
  const lines = [...pairs].map((key) => {
    const [orderNo, wclItemNo] = key.split("|");
    return { orderNo, wclItemNo };
  });
  const { results } = await api.post<{ results: CustPartRefResult[] }>("/admin/cust-part-refs", { lines });
  return results;
}

export async function convertToPrintData(csvData: Record<string, string>[]) {
  const api = useApi();
  // get order CUST_ITEM_NUMBER form mapping
  const custItems = await lookupCustItemNumbers(csvData);
  const custPartRefs = await lookupCustPartNos(csvData);
  const VENDER_CODE = 71279;
  // Resolve the order/part info for a CSV row; null = skipped row (no MOQ or
  // MOQ exceeds the row qty — these rows produce no labels at all).
  const resolveCustItem = (row: Record<string, string>) => {
    const custItem = custItems.find(cu => cu.wclItemNo === row.物料號 && cu.orderNo === row.單號);
    if (!custItem || !custItem.moq || custItem.moq > Number(row.數量)) return null;
    return custItem;
  };

  // 1 label 1 number: pre-count the labels this CSV will produce so one
  // /admin/sequences/next call can reserve the exact contiguous block from the
  // weekly counter (custom_label_weekly_serial, resets every Monday) — each
  // small label copy takes the next serial. (Box labels are template rohs-7
  // and carry no weekly serial.)
  let smallLabelCount = 0;
  for (const row of csvData) {
    const custItem = resolveCustItem(row);
    if (!custItem) continue;
    smallLabelCount += Math.floor(Number(row.數量) / custItem.moq);
  }
  const serialTotal = smallLabelCount;
  let nextSerialNo = serialTotal > 0
    ? (await api.post<{ key: string; start: number; count: number }>("/admin/sequences/next", {
        key: "custom_label_weekly_serial",
        count: serialTotal,
      })).start
    : 1;
  const nextWeekly = () => String(nextSerialNo++).padStart(6, "0");

  // first step loop all rows; rows are remembered for the rohs-7 box build
  let currentBoxCount = 0;
  const boxRows: { boxId: number; orderNo: string; wclItemNo: string; lotNo: string; qty: number; labelOne: string }[] = [];

  const result = csvData.reduce((f, c) => {
    // check if item new box
    const custItem = resolveCustItem(c);
    // skip rows without a usable MOQ (no labels produced)
    if (!custItem) {
      console.log('no moq item', custItem)
      return f
    }
    // create delivery date , orginal value : 2026-01-01, need to remove all - and / then remove first 2 letter
    const deliverDay = custItem.deliveryDate.replaceAll('-', '').replaceAll('/', '').slice(2)
    console.log("deliverDay", deliverDay)
    // update currentBoxCount
    if (Number(c.物品序列) === 1) {
      currentBoxCount++
    }
    const smallLabel = {
      barcode1: custItem.custItemNumber,
      dateCode: c.DATECODE,
      dateCode2: c.DATECODE,
      deliverDay: deliverDay,
      description: custItem.partNo,
      description2: custItem.itemDescription,
      invNo: c.單號,
      lotNo: c.LOTNO,
      lotNo2: c.LOTNO,
      partNo: custItem.partNo,
      qrcode: "", // overridden per copy — every small label gets its own weekly serial
      qrcode2: `${custItem.orderNo};${custItem.partNo};${custItem.moq};${c.LOTNO};${c.DATECODE}`,
      qty: custItem.moq,
      qty2: custItem.moq,
      reelno: "", // overridden per copy
      vendorCode: VENDER_CODE,
      boxId:currentBoxCount
    }
    const timeToPrint = new Array(Math.floor(Number(c.數量) / custItem.moq)).fill(null)
    // every small label copy gets its own weekly serial
    f.smalllabel.push(...timeToPrint.map(() => {
      const copyWeekly = nextWeekly()
      return {
        ...smallLabel,
        weekly_count: copyWeekly,
        qrcode: `${custItem.custItemNumber}*${c.LOTNO}*${c.DATECODE}*${VENDER_CODE}*${custItem.moq}*${VENDER_CODE}${deliverDay}${copyWeekly}`,
        reelno: VENDER_CODE+deliverDay+copyWeekly,
      }
    }))
    // insert to small label
    // remember the row for the rohs-7 box-label build (grouped after the loop)
    boxRows.push({
      boxId: currentBoxCount,
      orderNo: c["單號"],
      wclItemNo: c["物料號"],
      lotNo: c.LOTNO,
      qty: Number(c["數量"]),
      labelOne: c["標籤一"] ?? "",
    })
    // update
    return f
  }, {
    smalllabel: [],
  })

  // Box labels — template rohs-7, one label (one A4 page) per box
  // (物品序列 = 1 starts a box). items[] = one entry per part+lot group in
  // the box, in first-appearance order; merged rows accumulate qty.
  const partNoFor = (orderNo: string, wclItemNo: string): string =>
    custPartRefs.find(r => r.orderNo === orderNo && r.wclItemNo === wclItemNo)?.custPartNo ?? "";
  const boxes = new Map<number, typeof boxRows>();
  for (const r of boxRows) {
    if (!boxes.has(r.boxId)) boxes.set(r.boxId, []);
    boxes.get(r.boxId)!.push(r);
  }
  const totalBoxes = boxes.size;
  const boxLabels: Record<string, unknown>[] = [];
  // KOA-style qty: strip trailing zeros and append the zero count as the
  // exponent digit — 25000 → "253" (25×10³), 85000 → "853", 123 → "1230".
  const koaQty = (qty: number): string => {
    const s = String(qty);
    const stripped = s.replace(/0+$/, "");
    return `${stripped}${s.length - stripped.length}`;
  };
  let page = 0;
  for (const rowsInBox of boxes.values()) {
    page++;
    const first = rowsInBox[0];
    // group by (wclItemNo, lotNo), first-appearance order
    const groups: { orderNo: string; wclItemNo: string; lotNo: string; qty: number }[] = [];
    for (const r of rowsInBox) {
      const g = groups.find(x => x.wclItemNo === r.wclItemNo && x.lotNo === r.lotNo);
      if (g) g.qty += r.qty;
      else groups.push({ orderNo: r.orderNo, wclItemNo: r.wclItemNo, lotNo: r.lotNo, qty: r.qty });
    }
    // COO: last-but-… field of the scanned 標籤一 string (…;1153;MADE IN CHINA;)
    const coo = first.labelOne?.split(";")[10]?.trim() ?? "";
    boxLabels.push({
      items: groups.map((g, i) => ({
        item: String(i + 1),
        partNumber: '114701095.1',
        desc: g.wclItemNo,
        qty: g.qty.toLocaleString("en-US"),
        poNumber: '4000345118',
        drawingNo: "", // externally managed in our case — always empty
      })),
      cusNo: "惠州市蓝微新源技术有限公司",
      page: String(page),
      total: String(totalBoxes),
      // 0;<單號>;<current box>;<total box>;<parts in box>;<first item>;<qty KOA style>;<COO>;
      qrcode: `0;${first.orderNo};${page};${totalBoxes};${groups.length};${groups[0].wclItemNo};${koaQty(groups[0].qty)};${coo};`,
      cusNo2: first.orderNo,
    });
  }
  return { smalllabel: result.smalllabel, boxLabels };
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

export interface CustomLabelPrintRecord extends CustomLabelPrintSummary {
  payload: CustomLabelPrintPayload;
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

export function parseCustomLabelCsv(text: string): CustomLabelCsvResult {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // BOM would poison the first header name
  return buildResult(splitRecords(text));
}

/** Excel entry point: takes the array-of-arrays from
 *  XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" }) and feeds it
 *  through the same header-normalization pipeline as the CSV parser, so a
 *  Chinese or English Excel export behaves identically to the CSV. The xlsx
 *  lib itself is imported by the page, not this util. */
export function parseCustomLabelAoa(aoa: unknown[][]): CustomLabelCsvResult {
  const records = aoa.map((cells, i) => ({
    cells: cells.map((c) => String(c ?? "")),
    line: i + 1,
  }));
  return buildResult(records);
}

/** Shared pipeline: header normalization → rows keyed by header name →
 *  required-column gate. Used by both the CSV text parser and the Excel
 *  AOA entry point. */
function buildResult(allRecords: { cells: string[]; line: number }[]): CustomLabelCsvResult {
  const records = allRecords.filter((r) => r.cells.some((c) => c.trim() !== ""));
  if (records.length === 0) {
    return { header: [], rows: [], errors: [{ line: 0, kind: "empty" }] };
  }

  // Header → column index. English names are normalized to their canonical
  // Chinese key first; empty names (trailing comma) and duplicate names
  // (first wins) are dropped from the mapping.
  const headerCells = records[0].cells;
  const header: string[] = [];
  const indexByName = new Map<string, number>();
  headerCells.forEach((raw, i) => {
    const name = HEADER_ALIASES[raw.trim().toLowerCase()] ?? raw.trim();
    if (!name || indexByName.has(name)) return;
    indexByName.set(name, i);
    header.push(name);
  });

  const rows: Record<string, string>[] = [];
  const errors: CustomLabelCsvError[] = [];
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
