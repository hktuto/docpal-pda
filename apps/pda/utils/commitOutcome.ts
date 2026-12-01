import { I18nError } from "~/composables/i18nError";
import { ApiError } from "~/services/apiClient";

/** A 5xx can mean the transaction committed but response construction failed.
 *  Only confirmed domain/validation responses are safe to treat as definite. */
export function isUnknownCommitOutcome(error: unknown): boolean {
  return (
    (error instanceof I18nError && error.code === "network_error") ||
    (error instanceof ApiError && (error.status >= 500 || (error.status >= 200 && error.status < 300)))
  );
}

export function commitErrorCode(error: unknown): string | null {
  if (error instanceof I18nError) return error.code;
  if (error instanceof ApiError) {
    const bodyCode = error.body?.error ?? error.body?.message;
    if (typeof bodyCode === "string") return bodyCode;
    if (/^[a-z][a-z0-9_]*$/.test(error.message)) return error.message;
  }
  return null;
}
