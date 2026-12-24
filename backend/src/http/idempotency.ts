import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { and, eq, isNotNull, lte } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { idempotencyResponses } from "../db/schema.js";

export interface IdempotencyOptions {
  now?: () => number;
  retentionSeconds?: number;
}

const RETRYABLE_STATUSES = new Set([401, 403, 408, 429]);

/** The claim insert is atomic across requests and processes sharing SQLite. */
export function idempotencyMiddleware(db: Db, options: IdempotencyOptions = {}): MiddlewareHandler<{ Variables: { walletAddress: string } }> {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const retentionSeconds = options.retentionSeconds ?? 86_400;
  return async (c, next) => {
    const key = c.req.header("Idempotency-Key");
    if (key === undefined) return next();
    if (!/^[A-Za-z0-9._~-]{1,128}$/.test(key)) {
      return c.json({ code: "INVALID_IDEMPOTENCY_KEY", message: "Idempotency-Key must be 1–128 URL-safe characters." }, 400);
    }

    const walletAddress = c.get("walletAddress");
    const method = c.req.method;
    const path = c.req.path;
    const bodyHash = createHash("sha256").update(await c.req.raw.clone().text()).digest("hex");
    const expiresAt = now() + retentionSeconds;
    db.delete(idempotencyResponses).where(and(eq(idempotencyResponses.walletAddress, walletAddress), eq(idempotencyResponses.key, key), isNotNull(idempotencyResponses.status), lte(idempotencyResponses.expiresAt, now()))).run();
    const claimed = db.insert(idempotencyResponses).values({ walletAddress, key, method, path, bodyHash, expiresAt }).onConflictDoNothing().run();
    if (claimed.changes === 0) {
      const prior = db.select().from(idempotencyResponses).where(and(eq(idempotencyResponses.walletAddress, walletAddress), eq(idempotencyResponses.key, key))).get();
      if (!prior || prior.method !== method || prior.path !== path || prior.bodyHash !== bodyHash) {
        return c.json({ code: "IDEMPOTENCY_KEY_REUSED", message: "This idempotency key was used for a different request." }, 422);
      }
      if (prior.status === null || prior.responseBody === null) {
        c.header("Retry-After", "1");
        return c.json({ code: "IDEMPOTENCY_IN_PROGRESS", message: "This request is still running. Retry shortly." }, 409);
      }
      return new Response(prior.responseBody, { status: prior.status, headers: { "content-type": "application/json" } });
    }

    try {
      await next();
      // Server errors and refusals that a retry can clear (auth, a stale
      // assertion, rate limiting) release the key instead of being replayed.
      if (c.res.status >= 500 || RETRYABLE_STATUSES.has(c.res.status)) {
        db.delete(idempotencyResponses).where(and(eq(idempotencyResponses.walletAddress, walletAddress), eq(idempotencyResponses.key, key))).run();
      } else {
        const responseBody = await c.res.clone().text();
        db.update(idempotencyResponses).set({ status: c.res.status, responseBody, expiresAt: now() + retentionSeconds }).where(and(eq(idempotencyResponses.walletAddress, walletAddress), eq(idempotencyResponses.key, key))).run();
      }
    } catch (error) {
      db.delete(idempotencyResponses).where(and(eq(idempotencyResponses.walletAddress, walletAddress), eq(idempotencyResponses.key, key))).run();
      throw error;
    }
  };
}

export function purgeExpiredIdempotencyResponses(db: Db, now = Math.floor(Date.now() / 1000)): number {
  return db.delete(idempotencyResponses).where(and(isNotNull(idempotencyResponses.status), lte(idempotencyResponses.expiresAt, now))).run().changes;
}
