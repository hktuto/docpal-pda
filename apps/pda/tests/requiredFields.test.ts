import { describe, it, expect } from "vitest";
import { missingRequiredFields, missingFieldsFromError } from "~/utils/requiredFields";

// Brand required_fields client helpers (spec
// docs/superpowers/specs/2026-12-17-brand-required-fields-design.md): the
// queue pre-gate's effective-value judgment + the 409 body parse.

describe("missingRequiredFields", () => {
  it("returns the required fields with an empty effective value", () => {
    expect(
      missingRequiredFields(["date_code", "coo", "lot_code"], {
        dateCode: "2641",
        coo: "JP",
        lotCode: null,
      })
    ).toEqual(["lot_code"]);
  });

  it("treats empty strings as missing and empty settings as no gate", () => {
    expect(missingRequiredFields(["cow"], { cow: "  " })).toEqual(["cow"]);
    expect(missingRequiredFields([], { dateCode: null })).toEqual([]);
  });

  it("requires the exact enum keys", () => {
    expect(
      missingRequiredFields(["lot_code"], { lotCode: "L-1" })
    ).toEqual([]);
  });
});

describe("missingFieldsFromError", () => {
  it("parses the structured 409 body", () => {
    expect(
      missingFieldsFromError({
        body: { message: "missing_required_fields", requiredFields: ["coo", "cow"] },
      })
    ).toEqual(["coo", "cow"]);
  });

  it("returns [] for any other error shape", () => {
    expect(missingFieldsFromError(new Error("boom"))).toEqual([]);
    expect(
      missingFieldsFromError({ body: { message: "other", requiredFields: ["coo"] } })
    ).toEqual([]);
    expect(missingFieldsFromError({ body: { message: "missing_required_fields", requiredFields: "coo" } })).toEqual([]);
  });
});
