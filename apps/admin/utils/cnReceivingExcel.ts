/**
 * Client-side decoder for the customer receiving Excel (收貨確認及付款通知書 /
 * 收货确认及付款通知书, CN receiving upload — spec
 * 2026-10-16-customer-receiving-upload-design.md).
 *
 * Pure AOA in (the output of `XLSX.utils.sheet_to_json(ws, {header: 1, defval: ""})`
 * — the page does the XLSX.read), so this util never imports the xlsx lib.
 * Sheet layout: title row, label/value header rows (收貨辦事處 / 供應商 /
 * 發票號碼 / 編號 / 收貨日期, or their simplified-Chinese spellings), an item
 * table (訂單號 | 箱號 | 箱数 | 型號 | 摘要(D/C) | 數量(PCS) | 重量（KG) | 辦事處 | 发货项 |
 * 備註 — column subsets and simplified spellings tolerated) terminated by a
 * 合计 row, then footer/notice rows.
 *
 * Truck manifests (車單 — spec 2026-11-10-receiving-cn-truck-manifest-upload-
 * design.md) carry MANY supplier invoices per file in an English-headed table
 * (C/No. | Size | G.W | INVOICE NO | OFFICE NAME | PO NO | Our P/No. |
 * Quantity | 產品 | Description | 產地); `parseCnManifestAoa` decodes those
 * into one payload per INVOICE NO so the wizard can group the rows back.
 * Manifest uploads create ONE order for the whole truck — every invoice on
 * that order, created arrived with its put-away task (spec
 * 2026-11-17-receiving-cn-manifest-single-order-design.md) — while
 * confirmation (TE) sheets keep the one-pending-order-per-file scan chain.
 *
 * KOA Packlists (spec 2026-11-24-receiving-cn-koa-packlist-upload-design.md)
 * are a third English-headed format (Packlist | Invoice | Carton | Cus Po |
 * MPN | Ship Quantity | Ship Date | …); `parseCnKoaPacklistAoa` groups the
 * rows per Packlist — ONE pending order for the whole file, each Packlist an
 * invoice, then the confirm → scan chain like a TE sheet.
 */

export interface CnReceivingItem {
  /** 1-based position in the sheet's item table (assigned at parse time in
   *  row order; passes through to the workflow payload). */
  index: number;
  orderNo: string;
  /** 箱號 — the physical carton/CTN number (distinct from the cartonNo count). */
  ctnNo: string;
  cartonNo: string;
  /** True when the carton cell was filled in from a merged range (the group's
   *  carton count shows on every row it covers, but counts once toward the
   *  sheet carton total). Client-side marker — stripped before submit. */
  cartonMerged?: boolean;
  partNo: string;
  /** Optional parts-master WCL 料號. The truck manifest's OURP/NO. and the
   *  KOA packlist's Cus Item ship here (the sheet formats' wcl columns); the
   *  admin can also fill it on the verify screen. Wire-passed so the backend
   *  can resolve the canonical part keys from it when part_no alone is
   *  ambiguous or blank. */
  wclItemNo?: string;
  dateCode: string;
  qty: string;
  weight: string;
  office: string;
  poNo: string;
  remark: string;
  /** Manifest only: the row's INVOICE NO group (the manifest parser stamps
   *  it per row so a whole-truck draft can regroup its items per invoice). */
  invoiceNo?: string;
}

export interface CnReceivingPayload {
  receivedOffice: string;
  supplier: string;
  receiptNo: string;
  invoiceNo: string;
  /** YYYY-MM-DD (empty when the sheet carries no recognizable date). */
  receivedDate: string;
  items: CnReceivingItem[];
}

export interface CnReceivingParseResult extends CnReceivingPayload {
  /** Σ parsed numeric cartonNo / qty across the items (cross-check banner). */
  totals: { carton: number; qty: number };
  /** The 合计 row as printed on the sheet, when present (cross-check target). */
  sheetTotals: { carton: number | null; qty: number | null } | null;
}

/** Strip ALL whitespace (the 編號 label ships as `編    號:`), full-width
 *  parens → half-width, trailing colon (label cells end with `:`/`：`). */
function normLabel(value: unknown): string {
  return String(value ?? "")
    .replace(/\s+/g, "")
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/[:：]+$/, "");
}

/** Header-text normalization for the item table column row. */
function normHeader(value: unknown): string {
  return String(value ?? "")
    .replace(/\s+/g, "")
    .replace(/（/g, "(")
    .replace(/）/g, ")");
}

function text(value: unknown): string {
  return String(value ?? "").trim();
}

/** Excel serial date → YYYY-MM-DD. Whole-day math from the 1900 date system
 *  epoch (serial 1 = 1900-01-01; the 1899-12-30 base absorbs the 1900 leap
 *  bug) — identical to XLSX.SSF.parse_date_code for date-only serials. */
function serialToDate(serial: number): string {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(serial) * 86_400_000);
  if (!Number.isFinite(d.getTime())) return "";
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Serials plausibly in the 1954–2078 range — outside that a bare number is
 *  more likely a qty/date-code than a date. */
function toDateString(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value >= 20000 && value <= 80000 ? serialToDate(value) : "";
  }
  const s = text(value);
  const m = s.match(/^(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})日?$/);
  if (m) {
    return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  }
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

const LABEL_FIELDS: Record<string, keyof Pick<CnReceivingPayload, "receivedOffice" | "supplier" | "receiptNo" | "invoiceNo" | "receivedDate">> = {
  收貨辦事處: "receivedOffice",
  收货办事处: "receivedOffice",
  供應商: "supplier",
  供应商: "supplier",
  發票號碼: "receiptNo",
  发票号码: "receiptNo",
  編號: "invoiceNo",
  编号: "invoiceNo",
  收貨日期: "receivedDate",
  收货日期: "receivedDate",
};

const ITEM_COLUMNS: Record<string, keyof CnReceivingItem> = {
  訂單號: "orderNo",
  订单号: "orderNo",
  箱號: "ctnNo",
  箱号: "ctnNo",
  箱数: "cartonNo",
  箱數: "cartonNo",
  型號: "partNo",
  型号: "partNo",
  // dateCode only via the explicit D/C header — a bare 摘要 column carries
  // free-text notes (end-customer names on KOA sheets), NOT the date code.
  "摘要(D/C)": "dateCode",
  數量: "qty",
  数量: "qty",
  "數量(PCS)": "qty",
  "数量(PCS)": "qty",
  "重量(KG)": "weight",
  辦事處: "office",
  办事处: "office",
  发货项: "poNo",
  發貨項: "poNo",
  備註: "remark",
  备注: "remark",
};

/** Item-table column header that opens the item table (traditional or
 *  simplified spelling). */
const ORDER_NO_HEADERS = new Set(["訂單號", "订单号"]);

function isBlankRow(row: unknown[]): boolean {
  return row.every((c) => text(c) === "");
}

/** One merged-cell range, in `XLSX.utils.sheet_to_json` AOA coordinates
 *  (identical to a worksheet's `!merges` entry). */
export interface AoaMergeRange {
  s: { r: number; c: number };
  e: { r: number; c: number };
}

/**
 * Fill merged cells down/across their range (a copy — the input AOA is not
 * mutated). Excel only carries the value in a merge's top-left cell; the
 * customer receiving sheet merges the poNo (发货项) and carton (箱数) columns
 * across an item group, so every row in the range shares the value. Only
 * empty cells are filled — real values are never overwritten, and files
 * without merges are untouched.
 *
 * Also returns `filled`: the set of `"row:col"` coordinates that received a
 * filled-in value, so the parser can tell an original cell apart from a
 * merge fill (a merged carton count shows on every covered row but counts
 * once toward the sheet carton total).
 */
export function fillMergedCells(
  aoa: unknown[][],
  merges: AoaMergeRange[] | undefined | null
): { aoa: unknown[][]; filled: Set<string> } {
  const filled = new Set<string>();
  const filledAoa = aoa.map((row) => [...row]);
  for (const m of merges ?? []) {
    if (!m || m.e.r < m.s.r || m.e.c < m.s.c) continue;
    const value = filledAoa[m.s.r]?.[m.s.c];
    if (text(value) === "") continue;
    for (let r = m.s.r; r <= m.e.r; r++) {
      for (let c = m.s.c; c <= m.e.c; c++) {
        if (text(filledAoa[r]?.[c]) === "") {
          if (!filledAoa[r]) filledAoa[r] = [];
          filledAoa[r][c] = value;
          if (r !== m.s.r || c !== m.s.c) filled.add(`${r}:${c}`);
        }
      }
    }
  }
  return { aoa: filledAoa, filled };
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const n = Number(text(value).replace(/,/g, ""));
  return Number.isFinite(n) && text(value) !== "" ? n : null;
}

/**
 * Parse a CN receiving sheet AOA into the verify/edit payload. Tolerates the
 * fixed form's quirks: label cells padded with inner/trailing whitespace and
 * colons, Excel serial dates, blank rows between item groups, full/half-width
 * parens in the qty/weight headers, and a 合计 row that may carry a trailing
 * colon.
 */
export function parseCnReceivingAoa(aoa: unknown[][], filledCells?: Set<string>): CnReceivingParseResult {
  const rows = (aoa ?? []).filter((r) => Array.isArray(r));

  // ---- item table header row (col 0 normalizes to 訂單號 / 订单号) ----
  let headerIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (ORDER_NO_HEADERS.has(normHeader(rows[i][0]))) {
      headerIdx = i;
      break;
    }
  }

  // ---- label/value header fields (rows above the item table) ----
  const header: Pick<CnReceivingPayload, "receivedOffice" | "supplier" | "receiptNo" | "invoiceNo" | "receivedDate"> = {
    receivedOffice: "",
    supplier: "",
    receiptNo: "",
    invoiceNo: "",
    receivedDate: "",
  };
  const labelScanEnd = headerIdx >= 0 ? headerIdx : rows.length;
  for (let r = 0; r < labelScanEnd; r++) {
    const row = rows[r];
    for (let c = 0; c < row.length; c++) {
      const field = LABEL_FIELDS[normLabel(row[c])];
      if (!field || header[field]) continue;
      for (let v = c + 1; v < row.length; v++) {
        const value = row[v];
        if (text(value) === "") continue;
        // Some sheets duplicate the label as a cell ("編號:" then "編 號:")
        // before the real value — a candidate that is itself a label is
        // skipped, not taken as the value.
        if (LABEL_FIELDS[normLabel(value)]) continue;
        header[field] = field === "receivedDate" ? toDateString(value) : text(value);
        break;
      }
    }
  }

  // ---- item rows ----
  const items: CnReceivingItem[] = [];
  let sheetTotals: CnReceivingParseResult["sheetTotals"] = null;
  if (headerIdx >= 0) {
    const colMap: (keyof CnReceivingItem | null)[] = rows[headerIdx].map(
      (h) => ITEM_COLUMNS[normHeader(h)] ?? null
    );
    const cartonIdx = colMap.indexOf("cartonNo");
    for (let r = headerIdx + 1; r < rows.length; r++) {
      const row = rows[r];
      const c0 = normLabel(row[0]);
      if (c0.startsWith("合计") || c0.startsWith("合計")) {
        const qtyIdx = colMap.indexOf("qty");
        sheetTotals = {
          carton: cartonIdx >= 0 ? toNumber(row[cartonIdx]) : null,
          qty: qtyIdx >= 0 ? toNumber(row[qtyIdx]) : null,
        };
        break;
      }
      if (c0.startsWith("收貨注意事項") || c0.startsWith("收货注意事项")) break;
      if (isBlankRow(row)) continue;
      const item: CnReceivingItem = { index: items.length + 1, orderNo: "", ctnNo: "", cartonNo: "", partNo: "", dateCode: "", qty: "", weight: "", office: "", poNo: "", remark: "" };
      let any = false;
      for (let c = 0; c < row.length; c++) {
        const field = colMap[c];
        if (!field || field === "index" || field === "cartonMerged") continue;
        const value = text(row[c]);
        if (value !== "") any = true;
        // String() on purpose: qty/cartonNo/dateCode are stringified on the
        // wire and poNo can exceed 2^53 as a number.
        item[field] = String(row[c] ?? "").trim();
      }
      if (cartonIdx >= 0 && filledCells?.has(`${r}:${cartonIdx}`)) item.cartonMerged = true;
      // A row counts as an item only when one of its key fields is present —
      // a separator row that happens to sit inside a merged poNo range (its
      // empty cells filled by fillMergedCells) must not become an item.
      const hasKeyField = text(item.orderNo) !== "" || text(item.partNo) !== "" || text(item.qty) !== "";
      if (any && hasKeyField) items.push(item);
    }

    // 箱號-only sheets (KOA style): no 箱数 column exists, and the box count
    // is implicit — rows sharing 訂單號+型號 are the individual boxes of one
    // group. Stamp the group size on EVERY row (like the merged 箱数 cells TE
    // sheets ship, so no row reads blank; a lone box shows 1), merge-marking
    // the followers so the carton Σ counts the group once.
    // shortcut: derives only when the 箱数 column is ABSENT — sheets that
    // ship an empty 箱数 column keep their blanks; upgrade path is to also
    // derive then.
    const ctnIdx = colMap.indexOf("ctnNo");
    if (cartonIdx < 0 && ctnIdx >= 0 && items.some((i) => i.ctnNo !== "")) {
      const groupsOf = new Map<string, CnReceivingItem[]>();
      for (const item of items) {
        const key = `${item.orderNo}\u0000${item.partNo}`;
        const g = groupsOf.get(key);
        if (g) g.push(item);
        else groupsOf.set(key, [item]);
      }
      for (const group of groupsOf.values()) {
        for (const [j, item] of group.entries()) {
          item.cartonNo = String(group.length);
          if (j > 0) item.cartonMerged = true;
        }
      }
    }
  }

  const totals = {
    carton: items.reduce((s, i) => s + (i.cartonMerged ? 0 : (toNumber(i.cartonNo) ?? 0)), 0),
    qty: items.reduce((s, i) => s + (toNumber(i.qty) ?? 0), 0),
  };

  return { ...header, receivedDate: header.receivedDate, items, totals, sheetTotals };
}

// --- truck manifest (車單) format ---------------------------------------------

/** Manifest item-table column labels (normHeader + uppercased) → item fields.
 *  `INVOICE NO` is the grouping key, handled separately. Size / 產品 /
 *  Description / 產地 (coo) have no home on the CN upload wire → dropped,
 *  same call as the 2026-07-27 210726 seed spec. */
const MANIFEST_COLUMNS: Record<string, keyof Pick<CnReceivingItem, "ctnNo" | "weight" | "office" | "orderNo" | "partNo" | "wclItemNo" | "qty" | "remark">> = {
  "C/NO.": "ctnNo",
  "G.W": "weight",
  OFFICENAME: "office",
  PONO: "orderNo", // customer PO — ships as wire poNo via the standard swap
  // OURP/NO. is a wcl_item_no (the master's business key), not a bare
  // part_no — ship it on the wclItemNo wire field so the backend's
  // wcl-first resolution hits it precisely.
  "OURP/NO.": "wclItemNo",
  QUANTITY: "qty",
  REMARK: "remark",
  "備註": "remark",
};

/**
 * Decode a truck-manifest sheet into one payload per INVOICE NO (multi-brand
 * truck: each invoice group is single-brand). Continuation rows carry a blank
 * C/No. and belong to the carton above (carried down). Rows without an
 * INVOICE NO — the NIL/reserved-carton rows and the trailing 紙板/合成板/膠板
 * packing summaries — are not items and are skipped. Every item is stamped
 * with its group's INVOICE NO (`item.invoiceNo`) so the upload page can build
 * the whole-truck single draft (spec 2026-11-17) and regroup per invoice on
 * the wire.
 */
export function parseCnManifestAoa(aoa: unknown[][]): CnReceivingParseResult[] {
  const rows = (aoa ?? []).filter((r) => Array.isArray(r));

  // ---- item table header row: col 0 "C/No." + an "INVOICE NO" column ----
  let headerIdx = -1;
  let invoiceIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (normHeader(rows[i][0]).toUpperCase() !== "C/NO.") continue;
    const ii = rows[i].findIndex((h) => normHeader(h).toUpperCase() === "INVOICENO");
    if (ii >= 0) {
      headerIdx = i;
      invoiceIdx = ii;
      break;
    }
  }
  if (headerIdx < 0) return [];

  // ---- Date :/Ref : label rows above the item table ----
  let receivedDate = "";
  let receiptNo = "";
  for (let r = 0; r < headerIdx; r++) {
    const row = rows[r];
    for (let c = 0; c < row.length; c++) {
      const label = normLabel(row[c]).toUpperCase();
      if (label !== "DATE" && label !== "REF") continue;
      for (let v = c + 1; v < row.length; v++) {
        const value = row[v];
        if (text(value) === "") continue;
        if (label === "DATE") receivedDate ||= toDateString(value);
        else receiptNo ||= text(value);
        break;
      }
    }
  }

  // Manifest columns are string fields only — index/cartonMerged can never
  // appear, so the item-field writes below stay type-safe.
  const colMap = rows[headerIdx].map(
    (h) => MANIFEST_COLUMNS[normHeader(h).toUpperCase()] ?? null
  );
  // Trailing remarks ship with an EMPTY header cell (帶GR / 補回資料) — take
  // the first unlabeled column past the mapped headers that has row data.
  let remarkIdx = colMap.indexOf("remark");
  if (remarkIdx < 0) {
    const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
    for (let c = invoiceIdx + 1; c < width; c++) {
      if (colMap[c] || text(rows[headerIdx][c] ?? "") !== "") continue;
      if (rows.slice(headerIdx + 1).some((r) => text(r[c] ?? "") !== "")) {
        remarkIdx = c;
        break;
      }
    }
  }

  interface Group {
    office: string;
    cartons: Set<string>;
    items: CnReceivingItem[];
  }
  const groups = new Map<string, Group>();
  let carriedCtn = "";
  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r];
    const invoiceNo = text(row[invoiceIdx]);
    if (invoiceNo === "" || isBlankRow(row)) continue;
    const ctnIdx = colMap.indexOf("ctnNo");
    const ctnCell = ctnIdx >= 0 ? text(row[ctnIdx]) : "";
    if (ctnCell !== "") carriedCtn = ctnCell;

    const item: CnReceivingItem = {
      index: 0, orderNo: "", ctnNo: carriedCtn, cartonNo: "", partNo: "", wclItemNo: "",
      dateCode: "", qty: "", weight: "", office: "", poNo: "",
      remark: remarkIdx >= 0 ? text(row[remarkIdx]) : "",
    };
    for (let c = 0; c < colMap.length; c++) {
      const field = colMap[c];
      if (!field || field === "ctnNo" || field === "remark") continue;
      // String() on purpose (same as the confirmation parser): qty/carton
      // stringify on the wire and long PO numbers must not lose precision.
      item[field] = String(row[c] ?? "").trim();
    }

    let g = groups.get(invoiceNo);
    if (!g) {
      g = { office: item.office, cartons: new Set<string>(), items: [] };
      groups.set(invoiceNo, g);
    }
    // Carton count per invoice group: each distinct C/No. counts once, the
    // continuation rows sharing it are merge-marked (Σ totals stay right).
    // shortcut: a physical carton spanning two invoices counts on BOTH
    // groups; upgrade if a consumer needs truck-unique carton sums.
    item.cartonNo = "1";
    if (item.ctnNo !== "") {
      if (g.cartons.has(item.ctnNo)) item.cartonMerged = true;
      else g.cartons.add(item.ctnNo);
    }
    if (g.office === "") g.office = item.office;
    item.invoiceNo = invoiceNo; // whole-truck draft regroups per invoice
    g.items.push(item);
  }

  return [...groups.entries()].map(([invoiceNo, g]) => {
    const items = g.items.map((item, i) => ({ ...item, index: i + 1 }));
    return {
      receivedOffice: g.office,
      supplier: "",
      receiptNo,
      invoiceNo,
      receivedDate,
      items,
      totals: {
        carton: items.reduce((s, i) => s + (i.cartonMerged ? 0 : (toNumber(i.cartonNo) ?? 0)), 0),
        qty: items.reduce((s, i) => s + (toNumber(i.qty) ?? 0), 0),
      },
      sheetTotals: null, // manifests print no 合计 row — the editor falls
      // back to the parse-time totals for its cross-check.
    };
  });
}

// --- KOA packlist format (spec
// docs/superpowers/specs/2026-11-24-receiving-cn-koa-packlist-upload-design.md)

/** KOA Packlist column labels (normHeader + uppercased) → item fields. The
 *  col-0 `Packlist` value is the invoice grouping key, handled separately
 *  (the `Invoice` column ships blank). `Cus Po` maps to orderNo — the wire
 *  swap turns it into poNo, like the manifest's PONO. Ship Date feeds the
 *  header receivedDate; COO / U8 Invoice Date / Drop Ship … have no wire
 *  home → dropped (same call as the manifest's Size / 產品 / Description). */
const KOA_PACKLIST_COLUMNS: Record<string, keyof Pick<CnReceivingItem, "ctnNo" | "weight" | "orderNo" | "partNo" | "wclItemNo" | "qty">> = {
  CARTON: "ctnNo",
  CUSPO: "orderNo",
  MPN: "partNo",
  // Cus Item is the master's wcl_item_no — ship it so the backend can
  // resolve the canonical keys wcl-first (same as the manifest's OURP/NO.).
  CUSITEM: "wclItemNo",
  "SHIPQUANTITY": "qty",
  "NETWEIGHT(KG)": "weight",
};

/**
 * Decode a KOA Packlist sheet (sample 金领导-科博达 11-05.xlsx): English-headed
 * export whose col-0 `Packlist` groups the rows — each distinct Packlist
 * becomes one invoice on the SAME pending order (the wire builder regroups
 * per invoiceNo). Rows without a Packlist value (the trailing `430箱`
 * carton-summary row) are skipped. Carton counting mirrors the manifest:
 * each distinct Carton value counts once per group, rows sharing it are
 * merge-marked. receivedDate = the group's first valid Ship Date serial.
 */
export function parseCnKoaPacklistAoa(aoa: unknown[][]): CnReceivingParseResult[] {
  const rows = (aoa ?? []).filter((r) => Array.isArray(r));

  // ---- item table header row: col 0 "Packlist" ----
  let headerIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (normHeader(rows[i][0]).toUpperCase() === "PACKLIST") {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return [];

  const colMap = rows[headerIdx].map(
    (h) => KOA_PACKLIST_COLUMNS[normHeader(h).toUpperCase()] ?? null
  );
  const ctnIdx = colMap.indexOf("ctnNo");
  const dateIdx = rows[headerIdx].findIndex((h) => normHeader(h).toUpperCase() === "SHIPDATE");

  interface Group {
    receivedDate: string;
    cartons: Set<string>;
    items: CnReceivingItem[];
  }
  const groups = new Map<string, Group>();
  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r];
    const packlist = text(row[0]);
    if (packlist === "" || isBlankRow(row)) continue;

    const item: CnReceivingItem = {
      index: 0, orderNo: "", ctnNo: "", cartonNo: "", partNo: "", wclItemNo: "",
      dateCode: "", qty: "", weight: "", office: "", poNo: "", remark: "",
    };
    for (let c = 0; c < colMap.length; c++) {
      const field = colMap[c];
      if (!field || field === "ctnNo") continue;
      // String() on purpose (same as the other parsers): qty stringify on
      // the wire and long PO numbers must not lose precision.
      item[field] = String(row[c] ?? "").trim();
    }
    item.ctnNo = ctnIdx >= 0 ? text(row[ctnIdx]) : "";

    let g = groups.get(packlist);
    if (!g) {
      g = { receivedDate: "", cartons: new Set<string>(), items: [] };
      groups.set(packlist, g);
    }
    if (g.receivedDate === "" && dateIdx >= 0) {
      // Ship Date ships as an Excel serial (46329/46330 in the sample) —
      // toDateString gates the plausible serial range for us.
      g.receivedDate = toDateString(row[dateIdx]);
    }
    // Carton count per Packlist group: each distinct Carton value counts
    // once, the rows sharing it are merge-marked (Σ totals stay right).
    item.cartonNo = "1";
    if (item.ctnNo !== "") {
      if (g.cartons.has(item.ctnNo)) item.cartonMerged = true;
      else g.cartons.add(item.ctnNo);
    }
    item.invoiceNo = packlist;
    g.items.push(item);
  }

  return [...groups.entries()].map(([invoiceNo, g]) => {
    const items = g.items.map((item, i) => ({ ...item, index: i + 1 }));
    return {
      receivedOffice: "",
      supplier: "",
      receiptNo: "",
      invoiceNo,
      receivedDate: g.receivedDate,
      items,
      totals: {
        carton: items.reduce((s, i) => s + (i.cartonMerged ? 0 : (toNumber(i.cartonNo) ?? 0)), 0),
        qty: items.reduce((s, i) => s + (toNumber(i.qty) ?? 0), 0),
      },
      sheetTotals: null, // packlists print no 合计 row — the editor falls
      // back to the parse-time totals for its cross-check.
    };
  });
}

// --- upload wizard drafts ---------------------------------------------------

/** Merge multiple KOA-packlist drafts (one per file) into ONE draft — the
 *  admin uploads several packlist Excels that become a single pending order,
 *  every Packlist on it as an invoice. Items keep their uids, indexes are
 *  renumbered 1..n across the merge; Packlist values repeated across files
 *  fold into the same invoice group on the wire. Caveat: a Packlist split
 *  across two files double-counts the cartons it shares between them (each
 *  file counted its own distinct cartons at parse time). Returns null when
 *  there is nothing to merge (fewer than two packlist drafts, or a mixed
 *  batch — TE sheets stay per-file, one truck manifest per file). */
export function mergeCnPacklistDrafts(drafts: CnReceivingDraft[]): CnReceivingDraft | null {
  const pack = drafts.filter((d) => d.mode === "packlist");
  if (pack.length < 2 || pack.length !== drafts.length) return null;
  const items = pack.flatMap((d) => d.items);
  const renumbered = items.map((item, i) => ({ ...item, index: i + 1 }));
  return {
    ...pack[0]!,
    uid: pack[0]!.uid,
    filename: pack.map((d) => d.filename).join(" + "),
    header: {
      ...pack[0]!.header,
      receivedDate: pack.map((d) => d.header.receivedDate).find((v) => v !== "") ?? "",
    },
    items: renumbered,
    totals: {
      carton: pack.reduce((s, d) => s + d.totals.carton, 0),
      qty: pack.reduce((s, d) => s + d.totals.qty, 0),
    },
    sheetTotals: null,
  };
}

/** One decoded sheet + the admin's edits (uid = stable row key for the table). */
export interface CnReceivingDraftItem extends CnReceivingItem {
  uid: number;
}

/** `manifest` = truck 車單 decoded sheet: ONE order for the whole truck —
 *  every invoice on it, created arrived with its put-away task, auto-create
 *  without the verify/edit step (spec 2026-11-17). `packlist` = KOA Packlist
 *  (spec 2026-11-24): ONE pending order for the whole file, every Packlist on
 *  it as an invoice, then the confirm → scan chain. Absent = a single-invoice
 *  confirmation (TE) sheet: one pending order, the confirm → scan chain. */
export type CnReceivingDraftMode = "manifest" | "packlist";

export interface CnReceivingDraft {
  uid: number;
  filename: string;
  mode?: CnReceivingDraftMode;
  /** Numbering brand (`[brand]-yyyymmdd-seq`) — admin-entered, uppercased.
   *  Ignored for manifest drafts (the order number comes from the truck
   *  Ref :). shortcut: no prefill from supplier profiles or 編號 parsing; the
   *  admin types it. Upgrade path: suggest from a single-brand
   *  supplier_profiles match on header.supplier. */
  brand: string;
  header: Pick<
    CnReceivingPayload,
    "receivedOffice" | "supplier" | "receiptNo" | "invoiceNo" | "receivedDate"
  >;
  items: CnReceivingDraftItem[];
  /** Σ captured at parse time (totals cross-check fallback). */
  totals: { carton: number; qty: number };
  /** The sheet's printed 合计 row, when present (cross-check target). */
  sheetTotals: { carton: number | null; qty: number | null } | null;
}

/** Swap the wire keys for one item: the sheet's 訂單號 cell value goes as
 *  `poNo`, the 发货项/PO cell value as `orderNo`. Client-only fields (uid,
 *  cartonMerged, invoiceNo) are stripped. */
function cnDraftItemToWire({
  uid: _uid,
  cartonMerged: _cm,
  invoiceNo: _inv,
  orderNo,
  poNo,
  ...rest
}: CnReceivingDraftItem): Record<string, unknown> {
  return { ...rest, orderNo: poNo, poNo: orderNo };
}

/** Build one POST /admin/receiving-cn/excel file entry. Wire contract (same
 *  as the retired DocPal upload): the submitted item keys are swapped
 *  relative to the sheet/UI — the 訂單號 cell value goes as `poNo`, the
 *  发货项 cell value as `orderNo`. Manifest drafts send `mode: "manifest"`
 *  with the items regrouped per INVOICE NO (one order, N invoices, arrived
 *  with the put-away task — spec 2026-11-17); no brand. */
export function cnDraftToEntry(draft: CnReceivingDraft): {
  filename: string;
  brand?: string;
  mode?: "manifest" | "packlist";
  payload: Record<string, unknown>;
} {
  if (draft.mode === "manifest") {
    const groups = new Map<string, CnReceivingDraftItem[]>();
    for (const item of draft.items) {
      const key = (item.invoiceNo ?? "").trim();
      const list = groups.get(key);
      if (list) list.push(item);
      else groups.set(key, [item]);
    }
    return {
      filename: draft.filename,
      mode: "manifest",
      payload: {
        receivedOffice: draft.header.receivedOffice,
        supplier: draft.header.supplier,
        receiptNo: draft.header.receiptNo,
        receivedDate: draft.header.receivedDate,
        invoices: [...groups.entries()].map(([invoiceNo, items]) => ({
          invoiceNo,
          // Merge-aware distinct-carton count per invoice (rows sharing a
          // carton are merge-marked at parse time).
          totalCtn: items.reduce((s, i) => s + (i.cartonMerged ? 0 : (toNumber(i.cartonNo) ?? 0)), 0),
          // Rows with no valid qty are dropped on submit — the gate routes
          // them to the editor's warning banner, and the backend re-validates.
          items: items.filter((item) => isCnQtyValid(item.qty)).map(cnDraftItemToWire),
        })),
      },
    };
  }
  // KOA packlist (spec 2026-11-24): the invoices[] payload shape of the
  // manifest, but pending — the backend derives the branded order number
  // from `brand` (admin-entered, e.g. KOA, or blank → the first item's
  // parts-master brand).
  if (draft.mode === "packlist") {
    const groups = new Map<string, CnReceivingDraftItem[]>();
    for (const item of draft.items) {
      const key = (item.invoiceNo ?? "").trim();
      const list = groups.get(key);
      if (list) list.push(item);
      else groups.set(key, [item]);
    }
    const brand = draft.brand.trim().toUpperCase();
    return {
      filename: draft.filename,
      mode: "packlist",
      ...(brand ? { brand } : {}),
      payload: {
        receivedOffice: draft.header.receivedOffice,
        supplier: draft.header.supplier,
        receiptNo: draft.header.receiptNo,
        receivedDate: draft.header.receivedDate,
        invoices: [...groups.entries()].map(([invoiceNo, items]) => ({
          invoiceNo,
          totalCtn: items.reduce((s, i) => s + (i.cartonMerged ? 0 : (toNumber(i.cartonNo) ?? 0)), 0),
          items: items.filter((item) => isCnQtyValid(item.qty)).map(cnDraftItemToWire),
        })),
      },
    };
  }
  const brand = draft.brand.trim().toUpperCase();
  return {
    filename: draft.filename,
    ...(brand ? { brand } : {}),
    payload: {
      ...draft.header,
      // Rows with no valid qty (empty / non-numeric / ≤ 0) stay visible in
      // the verify form but are dropped on confirm — checked at submit time
      // so a qty the admin fixed in the editor is still included.
      items: draft.items.filter((item) => isCnQtyValid(item.qty)).map(cnDraftItemToWire),
    },
  };
}

// --- upload data gate (auto-create check) -------------------------------------

/** Issue codes resolved by the caller via
 *  `admin.pages.receivingCn.gate.<code>` i18n keys. */
export type CnDraftIssueCode = "noInvoiceNo" | "noOrderNo" | "noPartNo" | "invalidQty" | "unknownPart" | "ambiguousPart";

export interface CnDraftIssue {
  code: CnDraftIssueCode;
  /** Sheet item row number (1-based); header issues carry none. */
  row?: number;
  /** The offending part key for unknownPart issues. */
  partNo?: string;
}

/** Positive-integer qty check shared by the gate, the verify-editor row
 *  highlight and the submit filter — items failing it are shown in the
 *  verify form but dropped from the wire payload on confirm. */
export function isCnQtyValid(qty: string): boolean {
  const n = Number(qty.trim());
  return Number.isInteger(n) && n > 0;
}

/** Check one decoded draft against the upload rules: 編號 header present and
 *  every item row having 訂單號, a parts-master-resolvable 型號 and a
 *  positive-integer qty. Manifest drafts have no single 編號 — their rows
 *  carry the INVOICE NO instead (checked per row). `partKnown` reads the
 *  batch-check cache (see composables/usePartsBrandCheck): true = known,
 *  false = not in the parts master (blocking), "ambiguous" = multiple master
 *  rows match (reminder — the caller decides how to surface it, it is not a
 *  data error). */
export function checkCnDraft(
  draft: CnReceivingDraft,
  partKnown: (key: string) => boolean | "ambiguous"
): CnDraftIssue[] {
  const issues: CnDraftIssue[] = [];
  if (draft.mode === undefined && draft.header.invoiceNo.trim() === "") {
    issues.push({ code: "noInvoiceNo" });
  }
  const seenUnknown = new Set<string>();
  for (const item of draft.items) {
    if (draft.mode !== undefined && (item.invoiceNo ?? "").trim() === "") {
      issues.push({ code: "noInvoiceNo", row: item.index });
    }
    if (item.orderNo.trim() === "") issues.push({ code: "noOrderNo", row: item.index });
    // Either parts key satisfies the gate — the manifest's OURP/NO. ships as
    // wclItemNo with a blank partNo. The wcl value checks through the same
    // parts-lookup (it hits either column).
    const key = item.partNo.trim() || (item.wclItemNo ?? "").trim();
    if (key === "") issues.push({ code: "noPartNo", row: item.index });
    else {
      const status = partKnown(key);
      const code = status === true ? null : status === "ambiguous" ? "ambiguousPart" : "unknownPart";
      if (code && !seenUnknown.has(cacheKeyOf(key))) {
        seenUnknown.add(cacheKeyOf(key));
        issues.push({ code, row: item.index, partNo: key });
      }
    }
    const q = item.qty.trim();
    if (!isCnQtyValid(q)) issues.push({ code: "invalidQty", row: item.index });
  }
  return issues;
}

function cacheKeyOf(key: string): string {
  return key.trim().replace(/\s+/g, " ").toLowerCase();
}
