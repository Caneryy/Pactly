/** Issue #360: persistence for the origins a shop allows to frame its widget. */
import { and, asc, eq } from "drizzle-orm";

import type { Db } from "./client.js";
import { shopEmbedOrigins } from "./schema.js";

export async function listEmbedOrigins(db: Db, providerProfileId: string): Promise<string[]> {
  const rows = await db
    .select()
    .from(shopEmbedOrigins)
    .where(eq(shopEmbedOrigins.providerProfileId, providerProfileId))
    .orderBy(asc(shopEmbedOrigins.createdAt), asc(shopEmbedOrigins.origin));
  return rows.map((row) => row.origin);
}

export async function addEmbedOrigin(db: Db, providerProfileId: string, origin: string, now: number): Promise<void> {
  await db.insert(shopEmbedOrigins).values({ providerProfileId, origin, createdAt: now }).onConflictDoNothing();
}

export async function removeEmbedOrigin(db: Db, providerProfileId: string, origin: string): Promise<void> {
  await db
    .delete(shopEmbedOrigins)
    .where(and(eq(shopEmbedOrigins.providerProfileId, providerProfileId), eq(shopEmbedOrigins.origin, origin)));
}
