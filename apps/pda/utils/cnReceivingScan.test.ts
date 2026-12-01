import { describe, expect, it } from "vitest";
import { cnDetailHasRequest, normalizePartKey, shouldApplyCnScanDetail } from "./cnReceivingScan";
import type { CnScanTaskDetail } from "~/services/types";

describe("normalizePartKey", () => {
  it("trims, uppercases, strips all whitespace", () => {
    expect(normalizePartKey(" ab 123 ")).toBe("AB123");
    expect(normalizePartKey(null)).toBe("");
    expect(normalizePartKey(undefined)).toBe("");
  });

  it("unwraps TE AMP(...) wrappers", () => {
    expect(normalizePartKey("AMP(640385-8)")).toBe(normalizePartKey("640385-8"));
  });
});

describe("shared CN detail revisions", () => {
  it("accepts initial, newer and equal snapshots; rejects older snapshots", () => {
    expect(shouldApplyCnScanDetail(null, 0)).toBe(true);
    expect(shouldApplyCnScanDetail(4, 5)).toBe(true);
    expect(shouldApplyCnScanDetail(5, 5)).toBe(true);
    expect(shouldApplyCnScanDetail(5, 4)).toBe(false);
  });

  it("reconciles only active events carrying the pending request ID", () => {
    const detail = {
      scanEvents: [{ clientScanId: "request-1" }, { clientScanId: null }],
    } as CnScanTaskDetail;
    expect(cnDetailHasRequest(detail, "request-1")).toBe(true);
    expect(cnDetailHasRequest(detail, "request-2")).toBe(false);
  });
});
