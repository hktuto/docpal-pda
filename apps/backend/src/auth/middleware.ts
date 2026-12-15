// Global auth middleware (registered in src/index.ts): every route requires
// `Authorization: Bearer <jwt>` except the allowlist below. On success the
// token user is stored as c.get("user"); failures are 401 `unauthorized`.
// `?token=` is accepted ONLY for GET /events because EventSource cannot set
// headers.
import type { Context, MiddlewareHandler, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { verifyAuthToken, type AuthTokenUser } from "./jwt.js";

export interface AuthVariables {
  user: AuthTokenUser;
}

function isOpenPath(path: string, method: string): boolean {
  if (path === "/health") return true;
  if (path === "/latency-ping") return true; // latency probe, leaks nothing
  if (path === "/auth/login" && method === "POST") return true;
  if (path === "/auth/login-token" && method === "POST") return true;
  // Public label-decode API for external systems (2026-11-18): read-only —
  // decodes a raw scan value against the supplier QR templates, no mutation,
  // no user data in the response. Usage doc: docs/backend/scan-decode-api.md.
  if (path === "/scan/decode" && method === "POST") return true;
  // Public KOA lot-code → date-code helper (2026-11-18): same read-only,
  // no-user-data rationale as /scan/decode.
  if (path === "/scan/koa-date-code" && method === "POST") return true;
  // Public date-code → KOA lot-code helper (reverse direction, 2026-11-18).
  if (path === "/scan/koa-lot-code" && method === "POST") return true;
  // Public parts-master lookup (2026-11-18): same read-only, no-user-data
  // rationale as /scan/decode — external systems resolve a part_no /
  // wcl_item_no to the master row(s) (identity, brand, description, MOQ).
  if (path === "/scan/part-details" && method === "POST") return true;
  // Dev Lab + dev preview routes stay open (browser pages, read-only —
  // devPreview.ts only ever runs GET reads over real order data).
  if (
    path.startsWith("/dev/lab") ||
    path.startsWith("/dev/picking-order") ||
    path.startsWith("/dev/receiving-order-cn") ||
    path.startsWith("/dev/label")
  )
    return true;
  // /dev/allocate requires a bearer token (audit 2026-11-06 #1).
  return false;
}

export const authMiddleware: MiddlewareHandler<{ Variables: AuthVariables }> = async (
  c: Context<{ Variables: AuthVariables }>,
  next: Next
) => {
  const path = c.req.path;
  if (isOpenPath(path, c.req.method)) return next();

  let token: string | undefined;
  const header = c.req.header("authorization");
  if (header?.startsWith("Bearer ")) token = header.slice("Bearer ".length).trim() || undefined;
  if (!token && c.req.method === "GET" && path === "/events") {
    token = c.req.query("token");
  }
  // Auto labeling machine endpoints (2026-11-12): the fixed machine token
  // (MACHINE_API_TOKEN) is accepted instead of a user JWT. Fail closed when
  // the env is unset (falls through to 401).
  if (path.startsWith("/auto-labeling")) {
    const machineToken = process.env.MACHINE_API_TOKEN?.trim();
    if (machineToken && token === machineToken) return next();
    throw new HTTPException(401, { message: "unauthorized" });
  }
  if (token) {
    try {
      c.set("user", await verifyAuthToken(token));
      return next();
    } catch {
      // fall through to 401
    }
  }
  throw new HTTPException(401, { message: "unauthorized" });
};

/** The authenticated user (set by authMiddleware on every non-open route). */
export function actorFrom(c: Context): AuthTokenUser {
  return (c as unknown as Context<{ Variables: AuthVariables }>).get("user");
}

/**
 * Username for task assignee-scoping only (BUG-042): the admin console
 * stamps `X-Client: admin` so its calls stay unfiltered while the PDA keeps
 * the per-operator queue — an admin logged into the PDA still gets filtered.
 * Keyed on the calling client, never the token's group. The header is
 * spoofable by design: this is work-routing visibility, not a security
 * boundary (the JWT still gates every route).
 */
export function visibilityUsername(c: Context): string | undefined {
  return c.req.header("x-client") === "admin" ? undefined : actorFrom(c).username;
}
