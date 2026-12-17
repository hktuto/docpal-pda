import { describe, expect, it } from "vitest";
import {
  labelMappingContentOf,
  labelMappingRowValue,
  labelMappingRowsError,
  labelMappingStoredKeyOf,
  toLabelMappingEditRow,
  type LabelMappingEditRow,
} from "~/utils/labelMappingRows";

// Multi-field value support for the admin label-mapping detail page
// (owner 2026-12-18, interpretation a): a table with a value_fields
// declaration edits one value column per declared field and stores a flat
// object per key; undeclared tables stay scalar. Includes the regression
// for the flatten bug (object values loaded through the page were
// JSON.stringify'd into the input and saved back as a plain string).

const KEYS = ["wcl_item_no"];
const FIELDS = ["partName", "code"];

function scalarRow(key: string, value: string): LabelMappingEditRow {
  return { keys: [key], values: { "": value } };
}

describe("toLabelMappingEditRow", () => {
  it("multi-field mode splits an object value into per-field cells", () => {
    const row = toLabelMappingEditRow("TE-A", { partName: "電阻", code: "C-1" }, KEYS, FIELDS);
    expect(row.keys).toEqual(["TE-A"]);
    expect(row.values).toEqual({ partName: "電阻", code: "C-1" });
  });

  it("multi-field mode blanks undeclared/absent fields", () => {
    const row = toLabelMappingEditRow("TE-A", { code: "C-1" }, KEYS, FIELDS);
    expect(row.values).toEqual({ partName: "", code: "C-1" });
  });

  it("multi-field mode parks a defensive scalar under the first declared field", () => {
    const row = toLabelMappingEditRow("TE-A", "電阻", KEYS, FIELDS);
    expect(row.values).toEqual({ partName: "電阻", code: "" });
  });

  it("scalar mode keeps the single value; object values stringify for display", () => {
    expect(toLabelMappingEditRow("TE-A", "電阻", KEYS, []).values).toEqual({ "": "電阻" });
    const row = toLabelMappingEditRow("TE-A", { partName: "電阻" }, KEYS, []);
    expect(row.values).toEqual({ "": '{"partName":"電阻"}' });
  });

  it("composite keys re-split back into per-field inputs", () => {
    const row = toLabelMappingEditRow("TE-A|PO-1", "x", ["wcl_item_no", "po_no"], []);
    expect(row.keys).toEqual(["TE-A", "PO-1"]);
  });
});

describe("labelMappingRowValue (flatten-bug regression)", () => {
  it("multi-field mode stores the non-blank declared fields as a flat object", () => {
    const row: LabelMappingEditRow = { keys: ["TE-A"], values: { partName: "電阻", code: "" } };
    expect(labelMappingRowValue(row, FIELDS)).toEqual({ partName: "電阻" });
  });

  it("scalar mode keeps a plain string a string", () => {
    expect(labelMappingRowValue(scalarRow("TE-A", "電阻"), [])).toBe("電阻");
  });

  it("scalar mode sends a JSON-object-looking value AS the object (round-trip survives)", () => {
    expect(labelMappingRowValue(scalarRow("TE-A", '{"partName":"電阻"}'), [])).toEqual({
      partName: "電阻",
    });
  });

  it("scalar mode keeps a literal text that only looks bracey a string", () => {
    expect(labelMappingRowValue(scalarRow("TE-A", "{not json"), [])).toBe("{not json");
    expect(labelMappingRowValue(scalarRow("TE-A", "[1,2]"), [])).toBe("[1,2]");
  });
});

describe("labelMappingRowsError", () => {
  it("flags an empty key", () => {
    expect(labelMappingRowsError([scalarRow("", "x")], KEYS, [])).toEqual({ code: "emptyKey" });
  });

  it("flags duplicate keys", () => {
    expect(
      labelMappingRowsError([scalarRow("TE-A", "x"), scalarRow("TE-A", "y")], KEYS, [])
    ).toEqual({ code: "dupKey", key: "TE-A" });
  });

  it("flags a scalar row with an empty value", () => {
    expect(labelMappingRowsError([scalarRow("TE-A", "  ")], KEYS, [])).toEqual({
      code: "rowEmpty",
      key: "TE-A",
    });
  });

  it("flags a multi-field row with every declared field blank", () => {
    const row: LabelMappingEditRow = { keys: ["TE-A"], values: { partName: "", code: " " } };
    expect(labelMappingRowsError([row], KEYS, FIELDS)).toEqual({ code: "rowEmpty", key: "TE-A" });
  });

  it("a multi-field row with one filled field passes", () => {
    const row: LabelMappingEditRow = { keys: ["TE-A"], values: { partName: "", code: "C-1" } };
    expect(labelMappingRowsError([row], KEYS, FIELDS)).toBeNull();
  });
});

describe("labelMappingContentOf", () => {
  it("multi-field rows build key → flat-object content, blank cells omitted", () => {
    const rows: LabelMappingEditRow[] = [
      { keys: ["TE-A"], values: { partName: "電阻", code: "C-1" } },
      { keys: ["TE-B"], values: { partName: "", code: "C-2" } },
    ];
    expect(labelMappingContentOf(rows, KEYS, FIELDS)).toEqual({
      "TE-A": { partName: "電阻", code: "C-1" },
      "TE-B": { code: "C-2" },
    });
  });

  it("scalar rows build key → string content (existing behaviour unchanged)", () => {
    expect(labelMappingContentOf([scalarRow("TE-A", "電阻")], KEYS, [])).toEqual({
      "TE-A": "電阻",
    });
  });

  it("composite key fields re-join with | on save", () => {
    const row: LabelMappingEditRow = { keys: ["TE-A", "PO-1"], values: { "": "x" } };
    expect(labelMappingStoredKeyOf(row, ["wcl_item_no", "po_no"])).toBe("TE-A|PO-1");
  });
});

// i18n parity for the new keys (same pattern as goodsVerifyI18nParity — a
// key missing from any locale renders the raw key path instead of text).
import zhHKRaw from "../i18n/locales/zh-HK";
import zhCNRaw from "../i18n/locales/zh-CN";
import enUSRaw from "../i18n/locales/en-US";

const VALUE_FIELD_KEYS = [
  "admin.pages.labelMapping.detailHintMultiField",
  "admin.pages.labelMapping.valueFieldsColumn",
  "admin.pages.labelMapping.valueFieldsHint",
  "admin.pages.labelMapping.scalarMode",
];

describe("value-fields i18n parity", () => {
  for (const key of VALUE_FIELD_KEYS) {
    it(`${key} exists in every locale`, () => {
      for (const raw of [zhHKRaw, zhCNRaw, enUSRaw]) {
        const parts = key.split(".");
        let node: unknown = raw as unknown;
        for (const p of parts) node = (node as Record<string, unknown>)?.[p];
        expect(typeof node === "string" && node.length > 0, `${key} in locale`).toBe(true);
      }
    });
  }
});
