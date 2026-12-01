import { beforeEach, describe, expect, it, vi } from "vitest";
import { createBackendWarehouseService } from "./backendWarehouse";

const BASE_URL = "http://backend.test";
const fetchMock = vi.fn();

function jsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  } as Response;
}

function service() {
  return createBackendWarehouseService({ apiBaseUrl: BASE_URL });
}

function lastCall() {
  const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  return { url: url as string, init: init as RequestInit, body: JSON.parse(init.body as string) };
}

describe("backendWarehouse shared CN scan contracts", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValue(jsonResponse({ order: {}, items: [], scanEvents: [] }));
  });

  it("posts aggregate request identity, source and serial unchanged", async () => {
    const input = {
      clientScanId: "00000000-0000-4000-8000-000000000001",
      source: "scan" as const,
      partNo: "PART-A",
      qty: 20,
      serialNo: "S1",
      raw: "RAW-1",
    };
    await service().scanCnTaskAggregate("order-1", input);
    expect(lastCall().url).toBe(`${BASE_URL}/receiving-cn/scan-tasks/order-1/scan-aggregate`);
    expect(lastCall().body).toEqual(input);
  });

  it("uses atomic group endpoints with line IDs and reviewed revision", async () => {
    await service().flagCnScanGroup("order-1", {
      itemIds: ["line-1", "line-2"], expectedRevision: 7, reason: "short_ship", qty: 20,
    });
    expect(lastCall().url).toBe(`${BASE_URL}/receiving-cn/scan-tasks/order-1/scan-groups/flag`);
    expect(lastCall().body).toEqual({ itemIds: ["line-1", "line-2"], expectedRevision: 7, reason: "short_ship", qty: 20 });

    await service().resetCnScanGroup("order-1", { itemIds: ["line-1"], expectedRevision: 8 });
    expect(lastCall().url).toBe(`${BASE_URL}/receiving-cn/scan-tasks/order-1/scan-groups/reset`);
    expect(lastCall().body).toEqual({ itemIds: ["line-1"], expectedRevision: 8 });
  });

  it("requires reviewed revision for event removal and finalize", async () => {
    await service().removeCnScanEvent("order-1", "event-1", { expectedRevision: 9 });
    expect(lastCall().url).toBe(`${BASE_URL}/receiving-cn/scan-tasks/order-1/scan-events/event-1/remove`);
    expect(lastCall().body).toEqual({ expectedRevision: 9 });

    await service().finalizeCnScanTask("order-1", { expectedRevision: 10, unresolvedAs: "short_ship" });
    expect(lastCall().url).toBe(`${BASE_URL}/receiving-cn/scan-tasks/order-1/finalize`);
    expect(lastCall().body).toEqual({ expectedRevision: 10, unresolvedAs: "short_ship" });
  });
});
