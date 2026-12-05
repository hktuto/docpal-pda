import { describe, expect, it } from "vitest";
import { ApiError } from "~/services/apiClient";
import { extractVerifyDiff } from "./labelVerifyDiff";

describe("label verify diff extraction (spec 2026-12-04)", () => {
  it("reads the structured label_verify_mismatch fields", () => {
    const err = new ApiError("mismatch", 409, {
      error: "label_verify_mismatch",
      fields: [
        { field: "qty", labelValue: "999", expected: "1000", status: "mismatch" },
        { field: "batch_ref", labelValue: "X", expected: null, status: "skipped" },
      ],
    });
    const diff = extractVerifyDiff(err)!;
    expect(diff.kind).toBe("mismatch");
    expect(diff.fields).toHaveLength(2);
    expect(diff.fields[0]!.field).toBe("qty");
  });

  it("reads label_unparsable as a parse failure", () => {
    const err = new ApiError("unparsable", 409, {
      error: "label_unparsable",
      message: 'anchor ";Q:" not found',
    });
    const diff = extractVerifyDiff(err)!;
    expect(diff.kind).toBe("unparsable");
    expect(diff.message).toBe('anchor ";Q:" not found');
  });

  it("returns null for other error shapes", () => {
    expect(extractVerifyDiff(new ApiError("label_not_printed", 409))).toBeNull();
    expect(extractVerifyDiff(new ApiError("mismatch", 409, { error: "lock_held" }))).toBeNull();
    expect(extractVerifyDiff(new Error("plain"))).toBeNull();
  });
});
