import type { MismatchReason } from "~/services/types";
import { I18nError } from "~/composables/i18nError";

// Client-side mismatch form validation (used by ReportIssueModal). The server
// re-validates the generic shape (reason present, qty non-negative int) on
// submit; reason-specific required inputs are enforced here.

export function computeReceivedQty(
  expectedQty: number,
  reason: MismatchReason,
  mismatchQty: number | null
): number {
  switch (reason) {
    case "short_ship":
    case "over_ship":
      // the operator inputs the correct (actual received) qty
      return mismatchQty ?? 0;
    case "wrong_part":
    case "expired":
    case "no_product_date":
    case "no_product_place":
    case "other":
      return 0;
    default:
      throw new I18nError("unhandled_mismatch_reason", { reason });
  }
}

export function validateMismatchInputs(
  expectedQty: number | null,
  reason: MismatchReason | null,
  mismatchQty: number | null,
  wrongPartNo: string | null,
  mismatchText: string | null
): void {
  if (!reason) {
    throw new I18nError("mismatch_reason_required");
  }

  const qty = mismatchQty ?? 0;

  if (!Number.isInteger(qty) || qty < 0) {
    throw new I18nError("quantity_must_be_non_negative_integer");
  }

  // expectedQty null = line qty unknown upstream — the expected-bound check
  // can't apply (the server re-validates on submit anyway).
  if (reason === "short_ship") {
    if (mismatchQty === null) {
      throw new I18nError("short_ship_qty_required");
    }
    if (expectedQty !== null && qty >= expectedQty) {
      throw new I18nError("short_ship_qty_below_expected");
    }
  }

  if (reason === "over_ship") {
    if (mismatchQty === null || qty <= 0) {
      throw new I18nError("quantity_must_be_greater_than_zero");
    }
    if (expectedQty !== null && qty <= expectedQty) {
      throw new I18nError("over_ship_qty_above_expected");
    }
  }

  if (reason === "wrong_part" && (!wrongPartNo || wrongPartNo.trim() === "")) {
    throw new I18nError("wrong_part_number_required");
  }

  if (reason === "expired" && (!mismatchText || mismatchText.trim() === "")) {
    throw new I18nError("expired_date_code_required");
  }

  if (reason === "other" && (!mismatchText || mismatchText.trim() === "")) {
    throw new I18nError("other_reason_required");
  }
}
