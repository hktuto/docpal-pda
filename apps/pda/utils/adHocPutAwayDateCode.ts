// Staged-item date code for the ad-hoc put-away batch (BUG fix 2026-12-09,
// tightened 2026-12-09: owner decision — no date-code default on ANY path).
//
// A date code is a label/manual fact: when the backend decode produces no
// date (e.g. a KOA QR without a date segment) the staged item keeps NULL —
// the old today-default (page-level, then scan-path-only after the first
// fix) fabricated a production date the label does not carry. The manual
// path posts an empty code as NULL too (the commit endpoint canonicalizes
// server-side at the lot boundary, spec 2026-10-22).

import { typedDateCodeStatus, type DateCodeFormat } from "./dateCode";

// Date-code input (2026-12-09, replaces the raw pass-through; 2026-12-17
// 4-digit validation): the same quick entry as ManualEntryModal — a
// complete, real 8-digit date converts to the flow's label-format code, an
// impossible 8-digit date (e.g. 20261332) or a 4-digit week code that is
// not plausible under the flow's format reading (wwyy: week first) is
// REJECTED (ok:false — never applied silently), and anything else
// (shorter inputs, other label formats) passes verbatim. Empty input
// clears (code:null).
export type BatchDateCodeResult =
  | { ok: false }
  | { ok: true; code: string | null };

export function resolveBatchDateCode(raw: string, format: DateCodeFormat): BatchDateCodeResult {
  const value = raw.trim();
  if (!value) return { ok: true, code: null };
  const result = typedDateCodeStatus(value, format);
  if (result.status === "invalid") return { ok: false };
  return { ok: true, code: result.status === "converted" ? result.code : value };
}

// Commit gate (owner 2026-12-31): every staged item must carry a date code
// before the ad-hoc batch can commit — a scanned label without a date
// segment and a manual entry left blank both stage NULL, and the
// supplement dialog collects one code per missing item. Whitespace-only
// values count as missing too (the commit canonicalizes server-side).
export function itemsMissingDateCode<T extends { dateCode?: string | null }>(items: readonly T[]): T[] {
  return items.filter((i) => !i.dateCode || i.dateCode.trim() === "");
}
