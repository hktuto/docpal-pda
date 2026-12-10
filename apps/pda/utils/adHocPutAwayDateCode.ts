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

import { labelDateCodeFromDate, type DateCodeFormat } from "./dateCode";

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
