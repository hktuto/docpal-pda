// Label-verify 409 extraction (spec 2026-12-04-label-verify-template-decode):
// the structured bodies — {error:"label_verify_mismatch", fields:[…]} and
// {error:"label_unparsable", …} — become the per-field diff / toast input.
// Shared by the labeling apply page and the label-check page.

import { ApiError } from "~/services/apiClient";
import type { LabelFieldCompare } from "~/services/types";

export interface VerifyDiff {
  kind: "mismatch" | "unparsable";
  fields: LabelFieldCompare[];
  /** Parse-reason line (unparsable); the page toasts its own i18n key. */
  message: string | null;
}

export function extractVerifyDiff(e: unknown): VerifyDiff | null {
  if (!(e instanceof ApiError) || !e.body || typeof e.body !== "object") return null;
  const error = (e.body as { error?: unknown }).error;
  if (error === "label_verify_mismatch" && Array.isArray((e.body as { fields?: unknown }).fields)) {
    const fields = ((e.body as { fields: unknown }).fields as LabelFieldCompare[]).filter(
      (f) => f && typeof f.field === "string"
    );
    return { kind: "mismatch", fields, message: null };
  }
  if (error === "label_unparsable") {
    const message = (e.body as { message?: unknown }).message;
    return { kind: "unparsable", fields: [], message: typeof message === "string" ? message : null };
  }
  return null;
}
