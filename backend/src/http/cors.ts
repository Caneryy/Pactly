/**
 * Issue #239: which other sites may call this API from a browser. The app
 * itself reaches it on its own origin (`/api`), where CORS plays no part, so
 * preview deployments with generated hostnames work without being listed.
 */
import type { MiddlewareHandler } from "hono";
import { cors } from "hono/cors";

import { ASSERTION_HEADER } from "../auth/assertion.js";

/** What the API's routes use, and the headers its callers send. */
export const CORS_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
export const CORS_HEADERS = ["Authorization", "Content-Type", "Idempotency-Key", ASSERTION_HEADER];

/** Answers CORS for exactly the listed origins (scheme, host and port). Any
 * other origin, or none, gets no CORS headers at all. Credentials are not
 * allowed: the session is a bearer token, never a cookie. */
export function corsAllowlist(allowedOrigins: readonly string[]): MiddlewareHandler {
  const allowed = new Set(allowedOrigins);
  const answer = cors({
    origin: (origin) => origin,
    allowMethods: CORS_METHODS,
    allowHeaders: CORS_HEADERS,
    exposeHeaders: ["Retry-After"],
    maxAge: 600,
  });
  return async (c, next) => {
    const origin = c.req.header("Origin");
    if (origin !== undefined && allowed.has(origin)) return answer(c, next);
    await next();
    c.header("Vary", "Origin", { append: true });
  };
}
