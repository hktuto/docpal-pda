// Pure row-mapping logic for the label-mapping detail page
// (label-mapping/[name]). Extracted so the multi-field value editing
// (owner 2026-12-18) and the scalar round-trip fix are vitest-covered;
// the Vue page owns the i18n mapping for the error codes.

export type MappingContentValue = string | number | Record<string, string | number>;

export interface LabelMappingEditRow {
  /** One raw value per declared keyField (composite keys re-split from "|"). */
  keys: string[];
  /** Multi-field mode: one entry per declared value field (blank = unused).
   *  Scalar mode: the single value under the "" key. */
  values: Record<string, string>;
}

export function toLabelMappingEditRow(
  storedKey: string,
  value: MappingContentValue,
  keyFields: string[],
  valueFields: string[]
): LabelMappingEditRow {
  const row: LabelMappingEditRow = { keys: [], values: {} };
  if (keyFields.length === 0) {
    row.keys = [storedKey];
  } else {
    // Stored composite key "A|B" splits back into the per-field inputs. A "|"
    // inside an actual value is unsupported by design (documented in the hint).
    const parts = storedKey.split("|");
    row.keys = keyFields.map((_, i) => parts[i] ?? "");
  }
  if (valueFields.length > 0) {
    const obj =
      typeof value === "object" && value !== null
        ? value
        : // Defensive: a scalar in a declared table (server rejects on write)
          // still shows, parked under the first declared field.
          { [valueFields[0] ?? ""]: String(value ?? "") };
    row.values = Object.fromEntries(
      valueFields.map((f) => {
        const v = (obj as Record<string, unknown>)[f];
        return [f, v === undefined || v === null ? "" : String(v)];
      })
    );
  } else {
    row.values[""] =
      typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? "");
  }
  return row;
}

export function labelMappingStoredKeyOf(row: LabelMappingEditRow, keyFields: string[]): string {
  const parts = keyFields.length > 0 ? row.keys.map((k) => k.trim()) : [row.keys[0]?.trim() ?? ""];
  return parts.join("|");
}

export type LabelMappingRowError = {
  code: "emptyKey" | "dupKey" | "rowEmpty";
  key?: string;
};

/** Client-side checks mirroring the server validator: non-empty keys, no
 *  duplicate keys, and per row at least one filled value (multi-field) /
 *  a non-empty value (scalar). */
export function labelMappingRowsError(
  rows: LabelMappingEditRow[],
  keyFields: string[],
  valueFields: string[]
): LabelMappingRowError | null {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = labelMappingStoredKeyOf(row, keyFields);
    if (key === "" || key === "|") return { code: "emptyKey" };
    if (seen.has(key)) return { code: "dupKey", key };
    seen.add(key);
    if (valueFields.length > 0) {
      if (!valueFields.some((f) => row.values[f]?.trim() !== "")) {
        return { code: "rowEmpty", key };
      }
    } else if (row.values[""]?.trim() === "") {
      return { code: "rowEmpty", key };
    }
  }
  return null;
}

/** Stored value for a row: flat object in multi-field mode (blank cells
 *  omitted); a scalar in scalar mode. Flatten-bug fix (2026-12-18): in
 *  scalar mode a value that parses as a flat object of scalars is sent AS
 *  the object (legacy object entries survive a round-trip through the
 *  page) — the server now rejects string-encoded objects. */
export function labelMappingRowValue(
  row: LabelMappingEditRow,
  valueFields: string[]
): string | Record<string, string | number> {
  if (valueFields.length > 0) {
    return Object.fromEntries(
      valueFields
        .map((f) => [f, row.values[f]?.trim() ?? ""] as const)
        .filter(([, v]) => v !== "")
    );
  }
  const raw = row.values[""]?.trim() ?? "";
  if (raw.startsWith("{") && raw.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        Object.values(parsed as Record<string, unknown>).every(
          (v) => typeof v === "string" || typeof v === "number"
        )
      ) {
        return parsed as Record<string, string | number>;
      }
    } catch {
      // fall through: a literal "{"…"}" text value
    }
  }
  return raw;
}

/** The whole content object for the PUT payload. */
export function labelMappingContentOf(
  rows: LabelMappingEditRow[],
  keyFields: string[],
  valueFields: string[]
): Record<string, MappingContentValue> {
  const content: Record<string, MappingContentValue> = {};
  for (const row of rows) {
    content[labelMappingStoredKeyOf(row, keyFields)] = labelMappingRowValue(row, valueFields);
  }
  return content;
}
