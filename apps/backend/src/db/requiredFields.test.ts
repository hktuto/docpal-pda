import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRequiredFields, REQUIRED_FIELD_VALUES, type RequiredField } from "./requiredFields.js";

// Pure enum validation — no DB (spec 2026-12-17-brand-required-fields-design.md).

test("parseRequiredFields: the locked enum is exactly the four batch fields", () => {
  assert.deepEqual([...REQUIRED_FIELD_VALUES], ["date_code", "coo", "cow", "lot_code"]);
});

test("parseRequiredFields: valid arrays round-trip (any order / subset)", () => {
  assert.deepEqual(parseRequiredFields(["date_code"]), ["date_code"]);
  assert.deepEqual(parseRequiredFields([]), []);
  assert.deepEqual(
    parseRequiredFields(["coo", "lot_code", "cow", "date_code"]),
    ["coo", "lot_code", "cow", "date_code"]
  );
});

test("parseRequiredFields: non-arrays and bad entries rejected (null = caller turns it into a 400)", () => {
  assert.equal(parseRequiredFields("date_code"), null);
  assert.equal(parseRequiredFields(null), null);
  assert.equal(parseRequiredFields([42]), null);
  assert.equal(parseRequiredFields(["date_code", "qty"]), null);
  assert.equal(parseRequiredFields([""]), null);
});

test("parseRequiredFields: duplicates rejected", () => {
  assert.equal(parseRequiredFields(["coo", "coo"]), null);
});

test("parseRequiredFields: entries are exact-match (no trimming / case folding)", () => {
  assert.equal(parseRequiredFields([" date_code "]), null);
  assert.equal(parseRequiredFields(["DATE_CODE"]), null);
});
