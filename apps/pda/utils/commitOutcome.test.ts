import { describe, expect, it } from "vitest";
import { I18nError } from "~/composables/i18nError";
import { ApiError } from "~/services/apiClient";
import { commitErrorCode, isUnknownCommitOutcome } from "./commitOutcome";

describe("commit outcome classification", () => {
  it("retains network, unreadable-success and 5xx outcomes for same-ID retry", () => {
    expect(isUnknownCommitOutcome(new I18nError("network_error"))).toBe(true);
    expect(isUnknownCommitOutcome(new ApiError("invalid response", 200))).toBe(true);
    expect(isUnknownCommitOutcome(new ApiError("server failed", 500))).toBe(true);
  });

  it("treats confirmed validation/domain responses as definite", () => {
    expect(isUnknownCommitOutcome(new ApiError("conflict", 409))).toBe(false);
    expect(isUnknownCommitOutcome(new ApiError("bad input", 400))).toBe(false);
    expect(isUnknownCommitOutcome(new I18nError("no_matching_item"))).toBe(false);
  });

  it("reads both plain i18n and structured API error codes", () => {
    expect(commitErrorCode(new I18nError("label_already_scanned"))).toBe("label_already_scanned");
    expect(commitErrorCode(new ApiError("conflict", 409, { message: "scan_request_conflict" }))).toBe("scan_request_conflict");
    expect(commitErrorCode(new ApiError("conflict", 409, { error: "scan_state_changed" }))).toBe("scan_state_changed");
  });
});
