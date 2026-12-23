import { inArray, lt } from "drizzle-orm";
import type { Db } from "./client.js";
import { walletLoginFailures } from "./schema.js";

const MAX_FAILURES = 3;
const INCREMENT_MS = 30_000;
const RESET_MS = 30 * 60_000;

export function walletLoginWait(db: Db, buckets: string[], now: number): number {
  return Math.max(0, ...db.select().from(walletLoginFailures)
    .where(inArray(walletLoginFailures.bucket, buckets)).all()
    .map(row => row.blockedUntil - now));
}

export function recordWalletLoginFailure(db: Db, buckets: string[], now: number) {
  db.transaction(tx => {
    tx.delete(walletLoginFailures).where(lt(walletLoginFailures.expiresAt, now)).run();
    const existing = tx.select().from(walletLoginFailures).where(inArray(walletLoginFailures.bucket, buckets)).all();
    for (const bucket of buckets) {
      const count = (existing.find(row => row.bucket === bucket)?.count ?? 0) + 1;
      const values = {
        count, blockedUntil: count > MAX_FAILURES ? now + INCREMENT_MS * (count - MAX_FAILURES + 1) : now,
        expiresAt: now + RESET_MS,
      };
      tx.insert(walletLoginFailures).values({ bucket, ...values })
        .onConflictDoUpdate({ target: walletLoginFailures.bucket, set: values }).run();
    }
  }, { behavior: "immediate" });
}

export function clearWalletLoginFailure(db: Db, bucket: string) {
  db.delete(walletLoginFailures).where(inArray(walletLoginFailures.bucket, [bucket])).run();
}
