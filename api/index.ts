/**
 * Single Vercel Node handler for the complete Hono API.
 *
 * `vercel.json` rewrites `/api/:path*` here with the original path in the
 * `path` query parameter. Reconstructing the URL before handing it to Hono
 * avoids relying on framework-specific filesystem catch-all semantics.
 *
 * State lives in one SQLite file in Vercel Blob. Every request runs against
 * a private copy of it, and `storage.ts`'s `runPersisted` saves the copy
 * back only if the request changed it, conditionally on nobody else having
 * saved in between (issue #262) -- replaying the request, or merging its
 * recorded changes, when somebody did. The client's response is held back
 * until that has succeeded; if it cannot, the client gets an error instead
 * of a success whose changes were lost.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";

import { Hono } from "hono";

import { createApp } from "../backend/src/app.js";
import { AnchorCacheStore } from "../backend/src/cache/store.js";
import { closeDatabase, openDatabase } from "../backend/src/db/client.js";
import { listCategories } from "../backend/src/db/categories.js";
import { runRunnerTicksOnce } from "../backend/src/runner.js";
import { decideServerlessReconcile } from "../backend/src/escrow/trustless-work/serverlessReconcile.js";
import { bindTrustlessWorkCircuit } from "../backend/src/escrow/trustless-work/circuit.js";
import { seedDemoData } from "../backend/src/seed/demoData.js";
import { CorruptSnapshotError, runPersisted, StateNotSavedError, type ObjectStore } from "./storage.js";
import { vercelBlobStore } from "./vercelBlobStore.js";

export const config = {
  runtime: "nodejs",
  maxDuration: 60,
};

const DATABASE_BLOB_PATH = "pactly/state.sqlite";
/** Stop starting new attempts this long before `maxDuration`, leaving time
 * to answer the client. */
const DEADLINE_MARGIN_MS = 10_000;
const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

interface BufferedResponse {
  status: number;
  headers: Headers;
  body: Buffer;
}

/** Above Vercel's own request body limit, so a real request never hits it. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Opens the database at `path` once to migrate it, and seeds the demo
 * listings into a brand-new one. */
async function setupDatabase(path: string): Promise<void> {
  const database = openDatabase(path, { ephemeral: true });
  try {
    if ((await listCategories(database.db)).length === 0) {
      await seedDemoData(database.db, "[vercel]");
    }
  } finally {
    closeDatabase(database);
  }
}

function send(res: ServerResponse, response: BufferedResponse): void {
  const cookies = response.headers.getSetCookie();
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie" && name !== "content-length") res.setHeader(name, value);
  });
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  res.setHeader("content-length", response.body.length);
  res.statusCode = response.status;
  res.end(response.body);
}

function sendError(res: ServerResponse, status: number, code: string, message: string, retryAfterSeconds?: number): void {
  const headers = new Headers({ "content-type": "application/json" });
  if (retryAfterSeconds !== undefined) headers.set("retry-after", String(retryAfterSeconds));
  send(res, { status, headers, body: Buffer.from(JSON.stringify({ error: code, message })) });
}

/** The handler, over any `ObjectStore` -- Vercel Blob in production, an
 * in-memory fake in tests. */
export function createHandler(store: ObjectStore): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return (req, res) => handle(store, req, res);
}

export default createHandler(vercelBlobStore());

async function handle(store: ObjectStore, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const startedAt = Date.now();
  const rewritten = new URL(req.url ?? "/api", "http://localhost");
  const path = rewritten.searchParams.get("path") ?? "";
  rewritten.searchParams.delete("path");
  rewritten.pathname = `/api${path ? `/${path.replace(/^\/+/, "")}` : ""}`;
  req.url = `${rewritten.pathname}${rewritten.search}`;

  // Issue #277: long-lived SSE responses are limited on the serverless
  // deployment. Answer 503 so the browser falls back to polling at once.
  if (/\/(me|bookings\/[^/]+)\/stream$/.test(rewritten.pathname)) {
    res.statusCode = 503;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ code: "STREAM_UNAVAILABLE", message: "Live updates are not available in this deployment." }));
    return;
  }
  const method = (req.method ?? "GET").toUpperCase();
  const host = req.headers.host ?? "localhost";
  const protocol = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0] ?? "https";
  const url = `${protocol}://${host}${req.url}`;
  // Read once: a replay needs the same body again.
  const body = READ_ONLY_METHODS.has(method) ? undefined : await readBody(req);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }

  const requestId = randomUUID();
  const workDir = `/tmp/pactly-${requestId}`;
  await mkdir(workDir, { recursive: true });

  try {
    const run = await runPersisted<BufferedResponse>({
      store,
      key: DATABASE_BLOB_PATH,
      workDir,
      requestId,
      describe: `${method} ${rewritten.pathname}`,
      lease: !READ_ONLY_METHODS.has(method),
      deadline: startedAt + config.maxDuration * 1000 - DEADLINE_MARGIN_MS,
      setup: setupDatabase,
      execute: async (databasePath) => {
        const database = openDatabase(databasePath, { ephemeral: true });
        try {
          bindTrustlessWorkCircuit(database.db);
          if (rewritten.pathname.includes("/bookings") || rewritten.pathname === "/api/health") {
            const decision = await decideServerlessReconcile(database.db, rewritten.pathname);
            await runRunnerTicksOnce(database.db, {
              bookingId: decision.bookingId,
              skipReconcile: !decision.runReconcile,
            });
          }
          const root = new Hono();
          root.route(
            "/api",
            createApp(database.db, {
              passkeySponsorAvailable: false,
              walletLoginAvailable: false,
              cacheStore: new AnchorCacheStore(database.sqlite),
            }),
          );
          const response = await root.fetch(
            new Request(url, { method, headers, ...(body !== undefined ? { body: new Uint8Array(body) } : {}) }),
            // `getConnInfo` (rate limiting) reads the socket from here; the
            // response itself is never written through it.
            { incoming: req },
          );
          return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
        } finally {
          closeDatabase(database);
        }
      },
    });
    send(res, run.result);
  } catch (error) {
    if (error instanceof CorruptSnapshotError) {
      console.error(`[storage] ${error.message}`);
      sendError(res, 503, "STATE_UNAVAILABLE", "The stored data could not be read. Nothing was changed.");
    } else if (error instanceof StateNotSavedError) {
      console.error(`[storage] ${method} ${rewritten.pathname}: ${error.message}`);
      if (error.retryable) {
        sendError(res, 503, "STATE_NOT_SAVED", "The request could not be saved because the service is busy. Please try again.", 1);
      } else {
        sendError(
          res,
          409,
          "STATE_CONFLICT",
          "The request reached an external service but its result could not be saved alongside a simultaneous change. It has been recorded for recovery; please refresh before retrying.",
        );
      }
    } else {
      throw error;
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
