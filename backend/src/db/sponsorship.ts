import { and, eq, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { sponsorSubmissions } from "./schema.js";

type Submission = typeof sponsorSubmissions.$inferInsert;

export function findSponsorship(db: Db, id: string) {
  return db.select().from(sponsorSubmissions).where(eq(sponsorSubmissions.id, id)).get();
}

export function reserveSponsorship(db: Db, row: Submission, budget: number): boolean {
  return db.transaction(tx => {
    const current = tx.select({
      used: sql<number>`coalesce(sum(coalesce(${sponsorSubmissions.chargedFee}, ${sponsorSubmissions.reservedFee})), 0)`,
    }).from(sponsorSubmissions).where(eq(sponsorSubmissions.day, row.day)).get();
    if ((current?.used ?? 0) + row.reservedFee > budget) return false;
    return tx.insert(sponsorSubmissions).values(row).onConflictDoNothing().run().changes === 1;
  }, { behavior: "immediate" });
}

export function finishSponsorship(db: Db, id: string, state: "confirmed" | "failed", chargedFee: number) {
  db.update(sponsorSubmissions).set({ state, chargedFee }).where(and(
    eq(sponsorSubmissions.id, id), eq(sponsorSubmissions.state, "pending"),
  )).run();
}
