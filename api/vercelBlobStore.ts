/**
 * Issue #262: `ObjectStore` (`storage.ts`) on Vercel Blob. The blob's ETag
 * is the version; conditional writes use `ifMatch`, and "only if absent"
 * uses `allowOverwrite: false`, which the service refuses for an existing
 * pathname.
 */
import { BlobError, BlobNotFoundError, BlobPreconditionFailedError, get, put } from "@vercel/blob";

import { PreconditionFailedError, type ObjectStore } from "./storage.js";

export function vercelBlobStore(): ObjectStore {
  return {
    async get(key) {
      let stored: Awaited<ReturnType<typeof get>>;
      try {
        stored = await get(key, { access: "private", useCache: false });
      } catch (error) {
        if (error instanceof BlobNotFoundError) return null;
        throw error;
      }
      if (!stored || stored.statusCode !== 200 || !stored.stream) return null;
      const bytes = new Uint8Array(await new Response(stored.stream).arrayBuffer());
      return { bytes, version: stored.blob.etag };
    },
    async put(key, bytes, condition) {
      try {
        const result = await put(key, Buffer.from(bytes), {
          access: "private",
          addRandomSuffix: false,
          contentType: key.endsWith(".sqlite") ? "application/vnd.sqlite3" : "application/json",
          cacheControlMaxAge: 60,
          ...("ifVersion" in condition ? { ifMatch: condition.ifVersion, allowOverwrite: true } : { allowOverwrite: false }),
        });
        return { version: result.etag };
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError) throw new PreconditionFailedError(key);
        if ("ifAbsent" in condition && error instanceof BlobError && /already exists/i.test(error.message)) {
          throw new PreconditionFailedError(key);
        }
        throw error;
      }
    },
  };
}
