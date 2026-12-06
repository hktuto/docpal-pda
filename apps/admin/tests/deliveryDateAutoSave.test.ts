import { describe, expect, it, vi } from "vitest";
import { useDeliveryDateAutoSave } from "~/composables/useDeliveryDateAutoSave";

// Owner request 2026-12-19: the picking-order delivery date auto-saves on
// change (the old Save-only flow lost edits when the admin forgot the
// button). Optimistic: rollback + visible error on failure, never silent.

describe("useDeliveryDateAutoSave", () => {
  it("syncs from the loaded order", () => {
    const auto = useDeliveryDateAutoSave({
      save: vi.fn(),
      refresh: vi.fn(),
      failureMessage: () => "failed",
    });
    auto.syncFrom({ deliveryDate: "2026-12-25T00:00:00+08:00" });
    expect(auto.value.value).toBe("2026-12-25");
    auto.syncFrom({ deliveryDate: null });
    expect(auto.value.value).toBe("");
  });

  it("saves a changed date and refreshes", async () => {
    const save = vi.fn().mockResolvedValue({});
    const refresh = vi.fn().mockResolvedValue(undefined);
    const auto = useDeliveryDateAutoSave({ save, refresh, failureMessage: () => "failed" });
    auto.syncFrom({ deliveryDate: "2026-12-25" });
    auto.value.value = "2026-12-31";
    await auto.onChange();
    expect(save).toHaveBeenCalledWith("2026-12-31");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(auto.error.value).toBe("");
    expect(auto.saving.value).toBe(false);
  });

  it("sends null when the date is cleared", async () => {
    const save = vi.fn().mockResolvedValue({});
    const auto = useDeliveryDateAutoSave({ save, refresh: vi.fn(), failureMessage: () => "failed" });
    auto.syncFrom({ deliveryDate: "2026-12-25" });
    auto.value.value = "";
    await auto.onChange();
    expect(save).toHaveBeenCalledWith(null);
  });

  it("ignores no-op changes", async () => {
    const save = vi.fn();
    const auto = useDeliveryDateAutoSave({ save, refresh: vi.fn(), failureMessage: () => "failed" });
    auto.syncFrom({ deliveryDate: "2026-12-25" });
    await auto.onChange(); // value === baseline
    expect(save).not.toHaveBeenCalled();
  });

  it("rolls the input back and surfaces the error on failure", async () => {
    const save = vi.fn().mockRejectedValue(new Error("boom"));
    const refresh = vi.fn();
    const auto = useDeliveryDateAutoSave({
      save,
      refresh,
      failureMessage: (e) => `save failed: ${(e as Error).message}`,
    });
    auto.syncFrom({ deliveryDate: "2026-12-25" });
    auto.value.value = "2026-12-31";
    await auto.onChange();
    expect(auto.value.value).toBe("2026-12-25"); // rolled back
    expect(auto.error.value).toBe("save failed: boom");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not clobber an in-flight edit when a reload syncs in", async () => {
    let release!: (v?: unknown) => void;
    const save = vi.fn().mockImplementation(() => new Promise((resolve) => (release = resolve)));
    const auto = useDeliveryDateAutoSave({ save, refresh: vi.fn(), failureMessage: () => "failed" });
    auto.syncFrom({ deliveryDate: "2026-12-25" });
    auto.value.value = "2026-12-31";
    const pending = auto.onChange();
    // A background SSE reload lands while the save is in flight.
    auto.syncFrom({ deliveryDate: "2026-12-25" });
    expect(auto.value.value).toBe("2026-12-31"); // optimistic edit preserved
    release();
    await pending;
    expect(auto.value.value).toBe("2026-12-31");
  });
});
