import { describe, expect, it } from "vitest";
import { buildCustomLabelPrintParams } from "~/utils/print";

// Archived custom-label reprint orientation (owner 2026-12-23 field report):
// the box branch hardcoded orientation:"landscape" — an old hardcoded rohs-7
// leftover — so v2 box reprints came out sideways. v2 payloads must follow
// the normal custom-print-label flow (no orientation → print-service
// default, template defines its own layout); legacy payloads keep
// landscape because the old box template really is a landscape sheet.

const PRINTER = { serviceId: "svc", deviceKey: "dev" };

describe("buildCustomLabelPrintParams orientation", () => {
  it("v2 box: no orientation (service default, template owns the layout)", () => {
    const params = buildCustomLabelPrintParams("tpl", [{ items: [] }], true, true, PRINTER);
    expect(params).toEqual({ templateId: "tpl", printingParams: [{ items: [] }] });
    expect("orientation" in params).toBe(false);
  });

  it("legacy box: keeps landscape (old rohs-7 sheet is horizontal)", () => {
    const params = buildCustomLabelPrintParams("rohs-7", [{}], true, false, PRINTER);
    expect(params.orientation).toBe("landscape");
  });

  it("small (inner): rides the picked printer, never landscape", () => {
    const v2 = buildCustomLabelPrintParams("tpl", [{}], false, true, PRINTER);
    expect(v2.serviceId).toBe("svc");
    expect(v2.deviceKey).toBe("dev");
    expect("orientation" in v2).toBe(false);
    const legacy = buildCustomLabelPrintParams("a4-lwxy-3-4", [{}], false, false, PRINTER);
    expect(legacy.serviceId).toBe("svc");
    expect("orientation" in legacy).toBe(false);
  });

  it("small without a picked printer: null service/device fields, no crash", () => {
    const params = buildCustomLabelPrintParams("tpl", [{}], false, true, null);
    expect(params.serviceId).toBeUndefined();
    expect(params.deviceKey).toBeUndefined();
  });
});
