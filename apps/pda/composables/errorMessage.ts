import { ApiError } from "~/services/apiClient";
import { I18nError } from "~/composables/i18nError";

const SNAKE_CODE = /^[a-z][a-z0-9_]*$/;

export function useErrorMessage() {
  const { t, te } = useI18n();

  return function errorMessage(e: unknown): string {
    if (e instanceof I18nError) {
      return t(`errors.${e.code}`, e.params ?? {});
    }
    // Structured JSON 409s (e.g. scan errors): translate the snake_case code
    // (body.error, else the message) when an errors.* key exists, passing the
    // remaining body fields as params — mirrors useReceivingScan's mapping.
    if (e instanceof ApiError && e.body) {
      const code =
        typeof e.body.error === "string" && SNAKE_CODE.test(e.body.error)
          ? e.body.error
          : SNAKE_CODE.test(e.message)
            ? e.message
            : null;
      if (code && te(`errors.${code}`)) {
        const { error: _e, message: _m, ...params } = e.body;
        // Shelf lists (e.g. transfer_source_pending) interpolate better joined.
        if (Array.isArray(params.shelves)) {
          const joined = params.shelves.join(", ");
          if (joined && code === "transfer_source_pending" && te("errors.transfer_source_pending_shelves")) {
            return t("errors.transfer_source_pending_shelves", {
              transferOrderNo: params.transferOrderNo ?? "",
              shelves: joined,
            });
          }
          params.shelves = joined;
        }
        return t(`errors.${code}`, params as Record<string, unknown>);
      }
    }
    if (e instanceof Error) {
      return e.message;
    }
    return String(e);
  };
}
