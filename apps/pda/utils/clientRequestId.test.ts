import { afterEach, describe, expect, it, vi } from "vitest";
import { newClientRequestId } from "./clientRequestId";

afterEach(() => vi.unstubAllGlobals());

describe("newClientRequestId", () => {
  it("uses randomUUID when available", () => {
    vi.stubGlobal("crypto", { randomUUID: () => "00000000-0000-4000-8000-000000000001" });
    expect(newClientRequestId()).toBe("00000000-0000-4000-8000-000000000001");
  });

  it("uses a UUID-v4 getRandomValues fallback on older/insecure WebViews", () => {
    vi.stubGlobal("crypto", {
      getRandomValues: (bytes: Uint8Array) => {
        for (let i = 0; i < bytes.length; i++) bytes[i] = i;
        return bytes;
      },
    });
    expect(newClientRequestId()).toBe("00010203-0405-4607-8809-0a0b0c0d0e0f");
  });
});
