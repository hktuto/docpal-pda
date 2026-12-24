// Excel workbook parsing for the Custom Print Label upload (owner 2026-12-30
// revision): the upstream tool exports old-style .xls (BIFF, code page 950 /
// Big5) that arrive as-is, plus modern .xlsx. SheetJS (`xlsx`, already in
// apps/admin) reads BOTH — exceljs cannot read BIFF .xls — and handles the
// code page decoding itself, so no client-side encoding detection is needed
// here.
//
// The first worksheet's grid becomes {cells, line} records fed into the SAME
// buildCustomLabelResult pipeline as the CSV path (no parallel parser):
// - header names canon-ize by name/alias first (see HEADER_ALIASES);
// - columns that miss the name match fall back to the standard export column
//   at the same POSITION — the upstream format's header names differ from the
//   standard export but the column order is identical (owner: "column header
//   名唔同，但次序係一樣");
// - numeric cells in 掃描時間/相關日期 are 1900-system Excel serials
//   (e.g. 46380.36…) and render as the same "dd/MM/yyyy HH:mm:ss" text the
//   standard CSV export carries, so rules behave identically across formats;
// - every other cell keeps its value verbatim (numbers → decimal text,
//   blanks → ""), including the Excel-only columns (Drawing Number, CUST_*,
//   Attribute_*, Label II/III, Site_Code, Voided…) so label_print_rules can
//   reference them by name.
import { buildCustomLabelResult, type CustomLabelCsvResult } from "~/utils/customLabelCsv";

export function isCustomLabelExcelFile(fileName: string): boolean {
  return /\.(xlsx|xls)$/i.test(fileName);
}

/** Parse the first worksheet of an uploaded .xls/.xlsx workbook.
 *  Throws when the bytes are not a readable workbook — the page renders the
 *  message via the excelParseError i18n key. */
export async function readCustomLabelWorkbook(buf: ArrayBuffer): Promise<CustomLabelCsvResult> {
  const XLSX = await import("xlsx");
  const wb = XLSX.read(buf);
  const sheetName = wb.SheetNames[0];
  const ws = sheetName ? wb.Sheets[sheetName] : undefined;
  if (!ws) throw new Error("no worksheet");
  // header:1 → array-of-arrays in sheet order; defval:null keeps blank cells
  // as null (→ "" downstream); raw keeps numbers as numbers so the
  // serial-date conversion can see them.
  const grid = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: null });
  const records = grid.map((cells, i) => ({ cells: cells ?? [], line: i + 1 }));
  return buildCustomLabelResult(records, { positional: true, excelSerialDates: true });
}
