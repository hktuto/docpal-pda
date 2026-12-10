// Staged-item date code for the ad-hoc put-away batch (BUG fix 2026-12-09).
//
// A scanned label's date code is a label fact: when the backend decode
// produces no date (e.g. a KOA QR without a date segment) the staged item
// keeps NULL — the old page-level default of stamping today's code on every
// empty dateCode also hit scanned items and fabricated a production date
// that the label does not carry. Only the manual-entry path defaults an
// empty code to today, in the flow's label format (the same value the
// date-code calendar picker applies — the commit endpoint canonicalizes
// server-side at the lot boundary, spec 2026-10-22).

import { labelDateCodeFromDate, ymdQuickEntryDateCode, type DateCodeFormat } from "./dateCode";

// Date-code input (2026-12-09, replaces the raw pass-through): the
// same YYYYMMDD quick entry as ManualEntryModal and the ad-hoc put-away
// batch / per-item inline inputs — a complete,
// real 8-digit date converts to the flow's label-format code, an impossible
// 8-digit date (e.g. 20261332) is REJECTED (ok:false — never applied
// silently), and anything else (4-digit week code, other label formats)
// passes verbatim. Empty input clears (code:null).
export type BatchDateCodeResult =
  | { ok: false }
  | { ok: true; code: string | null };

export function resolveBatchDateCode(raw: string, format: DateCodeFormat): BatchDateCodeResult {
  const value = raw.trim();
  if (!value) return { ok: true, code: null };
  const result = ymdQuickEntryDateCode(value, format);
  if (result.status === "invalid") return { ok: false };
  return { ok: true, code: result.status === "converted" ? result.code : value };
}

export function stageAdHocDateCode(
  dateCode: string | null,
  source: "scan" | "manual",
  format: DateCodeFormat,
  today: Date = new Date()
): string | null {
  if (dateCode) return dateCode;
  if (source === "scan") return null;
  return labelDateCodeFromDate(today, format);
}
