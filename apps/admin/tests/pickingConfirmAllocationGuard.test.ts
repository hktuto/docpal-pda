// Confirm-allocation guard (owner request 2026-12-23): the "Confirm
// allocation" button must not stamp a pending order `allocated` when any
// open item line still has allocatedQty < qty — it shows a warning instead.
// The status-override endpoint itself stays permissive (escape hatch);
// guarding is the helper + the OrderDetailView shortcut only.
import { describe, it, expect } from "vitest";
import { pickingAllocationShortfall } from "~/utils/pickingItemsDisplay";
import type { PickingItemRow } from "~/utils/flowApi";
// The runtime i18n config deep-merges the layers/i18n base over each app's
// locale file (same-code locales) — the test mirrors that merge so the new
// pickingOrders keys are checked in all three locales.
import baseZhHK from "../../../layers/i18n/i18n/locales/zh-HK";
import baseZhCN from "../../../layers/i18n/i18n/locales/zh-CN";
import baseEnUS from "../../../layers/i18n/i18n/locales/en-US";
import zhHKRaw from "../i18n/locales/zh-HK";
import zhCNRaw from "../i18n/locales/zh-CN";
import enUSRaw from "../i18n/locales/en-US";

const deepMerge = (base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object"
      ? deepMerge(base[k] as Record<string, unknown>, v as Record<string, unknown>)
      : v;
  }
  return out;
};

function item(overrides: Partial<PickingItemRow>): PickingItemRow {
  return {
    id: "item-1",
    partNo: "SII+SSP-T7-F(20PPM/12.5PF)",
    wclItemNo: "SII+SSP-T7-F(20PPM/12.5PF)",
    qty: 10,
    pickedQty: 0,
    allocatedQty: 0,
    lineId: "line-1",
    lineNumber: 1,
    shipmentNumber: 1,
    status: "open",
    allocations: [],
    packages: [],
    ...overrides,
  };
}

describe("pickingAllocationShortfall", () => {
  it("returns zeroes for a fully allocated order", () => {
    expect(pickingAllocationShortfall([item({ allocatedQty: 10 })])).toEqual({ itemCount: 0, qty: 0 });
  });

  it("returns zeroes for an empty items list", () => {
    expect(pickingAllocationShortfall([])).toEqual({ itemCount: 0, qty: 0 });
  });

  it("sums one short line", () => {
    expect(pickingAllocationShortfall([item({ allocatedQty: 6 })])).toEqual({ itemCount: 1, qty: 4 });
  });

  it("sums several short lines across parts", () => {
    const rows = [
      item({ id: "a", allocatedQty: 0 }),
      item({ id: "b", partNo: "KOA*ABC-1", qty: 5, allocatedQty: 5 }),
      item({ id: "c", partNo: "TE-123", qty: 7, allocatedQty: 2 }),
    ];
    expect(pickingAllocationShortfall(rows)).toEqual({ itemCount: 2, qty: 15 });
  });

  it("skips cancelled lines", () => {
    const rows = [
      item({ id: "a", status: "cancelled", allocatedQty: 0 }),
      item({ id: "b", allocatedQty: 10 }),
    ];
    expect(pickingAllocationShortfall(rows)).toEqual({ itemCount: 0, qty: 0 });
  });

  it("does not let over-allocated lines offset short ones", () => {
    const rows = [
      item({ id: "a", qty: 10, allocatedQty: 12 }),
      item({ id: "b", qty: 4, allocatedQty: 1 }),
    ];
    expect(pickingAllocationShortfall(rows)).toEqual({ itemCount: 1, qty: 3 });
  });
});

describe("confirmAllocationShortfall i18n parity", () => {
  const zhHK = deepMerge(baseZhHK as Record<string, unknown>, zhHKRaw as unknown as Record<string, unknown>);
  const zhCN = deepMerge(baseZhCN as Record<string, unknown>, zhCNRaw as unknown as Record<string, unknown>);
  const enUS = deepMerge(baseEnUS as Record<string, unknown>, enUSRaw as unknown as Record<string, unknown>);

  const resolve = (obj: Record<string, unknown>, path: string): unknown =>
    path.split(".").reduce<unknown>((acc, k) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[k] : undefined), obj);

  const KEY = "admin.pages.pickingOrders.confirmAllocationShortfall";

  it("exists in all three locales and interpolates count + qty", () => {
    for (const [name, locale] of [["zh-HK", zhHK], ["zh-CN", zhCN], ["en-US", enUS]] as const) {
      const value = resolve(locale, KEY);
      expect(value, name).toBeTruthy();
      expect(typeof value, name).toBe("string");
      const text = value as string;
      expect(text.includes("{count}"), `${name} keeps {count}`).toBe(true);
      expect(text.includes("{qty}"), `${name} keeps {qty}`).toBe(true);
    }
  });

  it("renders distinctly per locale", () => {
    const values = [zhHK, zhCN, enUS].map((l) => resolve(l, KEY));
    expect(new Set(values).size).toBe(3);
  });
});
