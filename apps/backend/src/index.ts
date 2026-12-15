import { Hono } from "hono";
import { cors } from "hono/cors";
import { authMiddleware, type AuthVariables } from "./auth/middleware.js";
import { healthRoute } from "./routes/health.js";
import { authRoute } from "./routes/auth.js";
import { adminRoute } from "./routes/admin/index.js";
import { receivingRoute } from "./routes/receiving.js";
import { putawayRoute } from "./routes/putaway.js";
import { putbackRoute } from "./routes/putback.js";
import { putawayCnRoute } from "./routes/putawayCn.js";
import { receivingCnRoute } from "./routes/receivingCn.js";
import { manualReceivingRoute } from "./routes/manualReceiving.js";
import { adHocPutAwayRoute } from "./routes/adhocPutaway.js";
import { shelfExchangeRoute } from "./routes/shelfExchange.js";
import { pickingRoute } from "./routes/picking.js";
import { internalTransferRoute } from "./routes/internalTransfer.js";
import { packRoute } from "./routes/pack.js";
import { packagingRoute } from "./routes/packaging.js";
import { shippingRoute } from "./routes/shipping.js";
import { configRoute } from "./routes/config.js";
import { goodsVerifyRoute } from "./routes/goodsverify.js";
import { stockSearchRoute } from "./routes/stocksearch.js";
import { boxesRoute } from "./routes/boxes.js";
import { labelsRoute } from "./routes/labels.js";
import { scanTemplatesRoute } from "./routes/scantemplates.js";
import { scanDecodeRoute } from "./routes/decode.js";
import { eventsRoute } from "./routes/events.js";
import { printRoute } from "./routes/print.js";
import { autoLabelingRoute } from "./routes/autoLabeling.js";
import { devRoute } from "./routes/dev.js";
import { devLabRoute } from "./routes/devLab.js";
import { devPreviewRoute } from "./routes/devPreview.js";
import { devReceivingCnRoute } from "./routes/devReceivingCn.js";
import { bugReportsRoute } from "./routes/bugReports.js";

export const app = new Hono<{ Variables: AuthVariables }>();

// POC: allow every origin by default — the app can be served from any web
// host (the APK's fixed server.url, LAN IPs, dev servers) and auth is a
// Bearer header, not cookies, so reflecting any origin leaks nothing. Set
// CORS_ORIGINS (comma-separated) to restrict to an allowlist instead.
// NB: "*" must reach hono as a STRING — an array ["*"] only matches a literal
// Origin: * request header and silently sends no Allow-Origin at all.
const corsOriginsEnv = process.env.CORS_ORIGINS?.trim();
const origins = !corsOriginsEnv || corsOriginsEnv === "*" ? "*" : corsOriginsEnv.split(",");

app.use("*", cors({ origin: origins, allowHeaders: ["Content-Type", "Last-Event-ID", "Authorization", "X-Client"], exposeHeaders: ["Content-Disposition"] }));
// Everything below requires a bearer token except /health, POST /auth/login
// and /dev/* (allowlist inside the middleware; GET /events also accepts
// ?token= for EventSource clients).
app.use("*", authMiddleware);
app.route("/", healthRoute);
app.route("/", authRoute);
app.route("/admin", adminRoute);
app.route("/", receivingRoute);
app.route("/", putawayRoute);
app.route("/", putbackRoute);
app.route("/", putawayCnRoute);
app.route("/", receivingCnRoute);
app.route("/manual-receiving", manualReceivingRoute);
app.route("/", adHocPutAwayRoute);
app.route("/", shelfExchangeRoute);
app.route("/", pickingRoute);
app.route("/", internalTransferRoute);
app.route("/", packRoute);
app.route("/", packagingRoute);
app.route("/", shippingRoute);
app.route("/", configRoute);
app.route("/", goodsVerifyRoute);
app.route("/", stockSearchRoute);
app.route("/", boxesRoute);
app.route("/", labelsRoute);
app.route("/", scanTemplatesRoute);
app.route("/", scanDecodeRoute);
app.route("/", eventsRoute);
app.route("/", printRoute);
app.route("/", autoLabelingRoute);
app.route("/", bugReportsRoute);
// Dev-only routes (/dev/allocate needs a token; /dev/lab* stays tokenless for
// the browser page); disable the whole mount with DEV_ROUTES=off.
if (process.env.DEV_ROUTES !== "off") {
  app.route("/", devRoute);
  app.route("/", devLabRoute);
  app.route("/", devPreviewRoute);
  app.route("/", devReceivingCnRoute);
}
