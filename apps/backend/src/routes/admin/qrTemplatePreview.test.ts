// Route-level tests for POST /admin/qr-template-preview — the admin QR-template
// editor's server-side draft decode (2026-12 cutover, spec 2026-12-02-brand-
// config-qr-profiles-design.md): the preview and the production decode share
// parseQrRaw so they can never drift.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { setupTestDb, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token;
});

function post(body: unknown) {
  return app.request("/admin/qr-template-preview", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("qr-template-preview: decodes a draft template with encodings (KOA zeros + month counter)", async () => {
  const res = await post({
    raw: ":RK73H1JTTD1002F::253:M:63048349:S613:KOA*RK73H2ATTD 2403F",
    qrTemplate:
      "^:(?<itemId>[^:]+):(?<subId>[^:]*):(?<qty>[^:]+):(?<ignore1>[^:]+):(?<lotCode>[^:]*):(?<serialNo>[^:]+):(?<wclItemNo>[^:]+)(?::[^:]*)*:?$",
    qtyEncoding: "koa_zeros",
    dateCodeEncoding: "koa_month_counter",
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.matched, true);
  assert.equal(body.parsed.partNo, "RK73H1JTTD1002F");
  assert.equal(body.parsed.qty, 25000); // "253" → 25 × 10^3
  assert.equal(body.parsed.dateCode, "4422"); // counter 63 → 2022-11-04 → ISO week 44
  assert.equal(body.parsed.serialNo, "S613");
});

test("qr-template-preview: no match → matched=false with empty parsed", async () => {
  const res = await post({
    raw: "not a label",
    qrTemplate: "^(?<itemId>A+) quit$",
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.matched, false);
  assert.equal(body.parsed.partNo, undefined);
});

test("qr-template-preview: validation + auth", async () => {
  const missing = await post({ raw: "x" });
  assert.equal(missing.status, 400);
  const noToken = await app.request("/admin/qr-template-preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ raw: "x", qrTemplate: "y" }),
  });
  assert.equal(noToken.status, 401);
});
