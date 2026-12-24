import { describe, expect, it } from "vitest";
import {
  chunkRows,
  parsePageBound,
  slicePageRange,
  validatePageRange,
  type CustomLabelPayloadV2,
} from "~/utils/customLabelCsv";
import zhHKRaw from "../i18n/locales/zh-HK";
import zhCNRaw from "../i18n/locales/zh-CN";
import enUSRaw from "../i18n/locales/en-US";

// Reprint page-range selection (owner 2026-12-23): the reprint dialog slices
// the paginated page array by a 1-based inclusive [start, end] range per
// target (small/box) — an output subset only; stored payload / serials /
// rows never change. Applied after pagesFor on both the print and PDF
// download paths, legacy 12-per-page grids and one-row-per-page payloads
// alike. Boundaries are inline errors (owner picked errors over clamping).

const pick = (locale: Record<string, unknown>, path: string): unknown =>
  path.split(".").reduce<unknown>((acc, k) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[k] : undefined), locale);

const PAGES = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ page: n }));

describe("slicePageRange", () => {
  it("empty bounds = full range", () => {
    const res = slicePageRange(PAGES, null, null);
    expect(res.error).toBeNull();
    expect(res.pages).toHaveLength(7);
  });

  it("slices a 1-based inclusive range", () => {
    const res = slicePageRange(PAGES, 3, 5);
    expect(res.error).toBeNull();
    expect(res.pages.map((p) => p.page)).toEqual([3, 4, 5]);
  });

  it("open bounds follow the closed one", () => {
    expect(slicePageRange(PAGES, 5, null).pages.map((p) => p.page)).toEqual([5, 6, 7]);
    expect(slicePageRange(PAGES, null, 2).pages.map((p) => p.page)).toEqual([1, 2]);
  });

  it("single page range", () => {
    const res = slicePageRange(PAGES, 4, 4);
    expect(res.pages.map((p) => p.page)).toEqual([4]);
  });

  it("boundary violations return inline error kinds, never clamped pages", () => {
    expect(slicePageRange(PAGES, 0, 3).error).toBe("startMin");
    expect(slicePageRange(PAGES, -2, 3).error).toBe("startMin");
    expect(slicePageRange(PAGES, 3, 8).error).toBe("endMax");
    expect(slicePageRange(PAGES, 4, 3).error).toBe("order");
    expect(slicePageRange(PAGES, 0, 3).pages).toEqual([]);
    expect(slicePageRange(PAGES, 3, 8).pages).toEqual([]);
    expect(slicePageRange(PAGES, 4, 3).pages).toEqual([]);
  });

  it("start beyond total is reported as endMax (Y >= X > total)", () => {
    expect(slicePageRange(PAGES, 9, 9).error).toBe("endMax");
  });

  it("works on legacy grid pages (chunkRows output) and flat one-row pages", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ i }));
    const grid = chunkRows(rows, 12).map((items) => ({ items }));
    expect(grid).toHaveLength(3);
    expect(slicePageRange(grid, 2, null).pages).toHaveLength(2);
    const flat = rows.map((row) => ({ ...row }));
    expect(slicePageRange(flat, 25, 40).error).toBe("endMax");
    expect(slicePageRange(flat, 28, 30).pages).toHaveLength(3);
  });

  it("does not mutate the source array", () => {
    const src = [...PAGES];
    slicePageRange(src, 2, 4);
    expect(src).toEqual(PAGES);
  });

  it("validates against the REAL total — 1..1 on 7 pages is fine (empty-array regression)", () => {
    // The old rangeError passed an empty array into the checker, so any
    // non-empty end reported endMax even when the real total allowed it.
    const res = slicePageRange(PAGES, 1, 1);
    expect(res.error).toBeNull();
    expect(res.pages.map((p) => p.page)).toEqual([1]);
  });

  it("empty page set never errors — callers handle empty output themselves", () => {
    expect(slicePageRange([], null, null)).toEqual({ pages: [], error: null });
    expect(slicePageRange([], 2, 5)).toEqual({ pages: [], error: null });
  });
});

describe("validatePageRange (real total)", () => {
  it("prefilled full range 1..total is valid", () => {
    expect(validatePageRange(1, 7, 7)).toBeNull();
    expect(validatePageRange(1, 1, 1)).toBeNull();
    expect(validatePageRange(1, 5, 7)).toBeNull();
    expect(validatePageRange(2, 4, 7)).toBeNull();
  });

  it("boundary violations with the real total", () => {
    expect(validatePageRange(0, 3, 7)).toBe("startMin");
    expect(validatePageRange(3, 8, 7)).toBe("endMax");
    expect(validatePageRange(4, 3, 7)).toBe("order");
    expect(validatePageRange(9, 9, 7)).toBe("endMax");
  });

  it("total 0 is never an error (blank or explicit bounds alike)", () => {
    expect(validatePageRange(null, null, 0)).toBeNull();
    expect(validatePageRange(1, 1, 0)).toBeNull();
    expect(validatePageRange(2, 5, 0)).toBeNull();
  });

  it("open bounds follow the closed one", () => {
    expect(validatePageRange(5, null, 7)).toBeNull();
    expect(validatePageRange(null, 2, 7)).toBeNull();
    expect(validatePageRange(8, null, 7)).toBe("order"); // open end = total, start beyond it
    expect(validatePageRange(0, null, 7)).toBe("startMin");
  });
});

describe("parsePageBound", () => {
  it("empty / blank / non-numeric = open bound (null)", () => {
    expect(parsePageBound("")).toBeNull();
    expect(parsePageBound("  ")).toBeNull();
    expect(parsePageBound(null)).toBeNull();
    expect(parsePageBound(undefined)).toBeNull();
    expect(parsePageBound("abc")).toBeNull();
  });

  it("parses integers from string and number inputs", () => {
    expect(parsePageBound("3")).toBe(3);
    expect(parsePageBound(3)).toBe(3);
    expect(parsePageBound("3.9")).toBe(3);
  });
});

describe("reprint page-range i18n parity", () => {
  const LOCALES: [string, Record<string, unknown>][] = [
    ["zh-HK", zhHKRaw as unknown as Record<string, unknown>],
    ["zh-CN", zhCNRaw as unknown as Record<string, unknown>],
    ["en-US", enUSRaw as unknown as Record<string, unknown>],
  ];
  const KEYS = [
    "admin.pages.customLabelPrints.rangeInner",
    "admin.pages.customLabelPrints.rangeOuter",
    "admin.pages.customLabelPrints.pageRangeFrom",
    "admin.pages.customLabelPrints.pageRangeMid",
    "admin.pages.customLabelPrints.pageRangeEnd",
    "admin.pages.customLabelPrints.pageRangeTotal",
    "admin.pages.customLabelPrints.pageRangeError.startMin",
    "admin.pages.customLabelPrints.pageRangeError.endMax",
    "admin.pages.customLabelPrints.pageRangeError.order",
  ];

  it.each(LOCALES)("%s: every page-range key exists in all three locales", (_name, locale) => {
    for (const key of KEYS) {
      const value = pick(locale, key);
      expect(value, key).toBeDefined();
      expect(typeof value).toBe("string");
    }
  });

  it.each(LOCALES)("%s: boundary error messages mention the total placeholder", (_name, locale) => {
    const endMax = pick(locale, "admin.pages.customLabelPrints.pageRangeError.endMax") as string;
    expect(endMax).toContain("{total}");
  });
});

describe("range applies to v2 payload pages without touching the payload", () => {
  it("v2 rendered rows chunk by slotCount then slice — stored payload untouched", () => {
    const payload: CustomLabelPayloadV2 = {
      version: 2,
      rows: [],
      header: [],
      inner: { templateId: "t", rendered: [{ s: 1 }, { s: 2 }, { s: 3 }, { s: 4 }, { s: 5 }] },
      outer: { templateId: "t", rendered: [{ s: 1 }, { s: 2 }] },
    } as unknown as CustomLabelPayloadV2;
    const pages = chunkRows(payload.inner.rendered as Record<string, unknown>[], 2).map(
      (items) => ({ items })
    );
    expect(pages).toHaveLength(3);
    const res = slicePageRange(pages, 2, 3);
    expect(res.error).toBeNull();
    expect(res.pages[0].items).toEqual([{ s: 3 }, { s: 4 }]);
    // Stored payload rows unchanged.
    expect(payload.inner.rendered).toHaveLength(5);
  });
});
