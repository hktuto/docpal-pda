import { describe, expect, it } from "vitest";
import { settleStickyShelf } from "~/utils/putAwayStickyShelf";

// Sticky-shelf settle rule (owner 2026-12-23): the put-away page's sticky
// shelf clears after every SUCCESSFUL commit that consumed it — label scan
// (commitPutAwayPortions), missing-fields retry (same commit fn), carton
// scan, pending piece "Add to shelf", skip-scan, CN batch confirm — and
// stays on any failure (409 missing_fields / error) so the retry re-uses
// it. All page paths route through settleStickyShelf; these tests pin the
// rule at that choke point.
function shelf(code: string | null = "A-01"): { value: string | null } {
  return { value: code };
}

describe("settleStickyShelf (clear sticky shelf after successful put-away commits)", () => {
  it("① label scan success → selectedShelf clears", () => {
    const s = shelf();
    settleStickyShelf(s, true);
    expect(s.value).toBeNull();
  });

  it("② missing-fields retry success → selectedShelf clears (same commit fn, committed=true)", () => {
    const s = shelf();
    settleStickyShelf(s, true);
    expect(s.value).toBeNull();
  });

  it("③ failure / 409 missing_fields → selectedShelf stays (operator re-uses it for the retry)", () => {
    const s = shelf();
    settleStickyShelf(s, false);
    expect(s.value).toBe("A-01");
  });

  it("④ pending piece committed to shelf → selectedShelf clears", () => {
    const s = shelf();
    settleStickyShelf(s, true);
    expect(s.value).toBeNull();
  });

  it("clearing is a no-op when nothing was selected (banner already hidden)", () => {
    const s = shelf(null);
    settleStickyShelf(s, true);
    expect(s.value).toBeNull();
    settleStickyShelf(s, false);
    expect(s.value).toBeNull();
  });
});
