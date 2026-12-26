/**
 * Issue #254: the booking screen's SEP-24 interactive popup trust check.
 * A `message` event is trusted only when its `origin` is exactly the anchor's
 * HTTPS origin; the message's own contents can never grant trust on their own.
 */

/** The HTTPS origin a message from `homeDomain` must carry. */
export function anchorOrigin(homeDomain: string): string | undefined {
  try {
    return new URL(`https://${homeDomain}`).origin;
  } catch {
    return undefined;
  }
}

/** True only for the anchor's own https origin (no http, no subdomains). */
export function isTrustedAnchorOrigin(origin: string, homeDomain: string): boolean {
  const expected = anchorOrigin(homeDomain);
  if (!expected) return false;
  if (!URL.canParse(origin)) return false;
  let actual: URL;
  try {
    actual = new URL(origin);
  } catch {
    return false;
  }
  return actual.protocol === "https:" && actual.origin === expected;
}

/** True when a popup message comes from the anchor's origin and reports that
 * the interactive deposit finished. A message from any other origin is
 * refused without looking at its data. */
export function isAnchorCompletionMessage(origin: string, data: unknown, homeDomain: string): boolean {
  if (!isTrustedAnchorOrigin(origin, homeDomain)) return false;
  if (typeof data !== "object" || data === null) return false;
  const payload = data as {
    type?: unknown;
    status?: unknown;
    transaction?: { status?: unknown } | null;
  };
  const type = typeof payload.type === "string" ? payload.type : "";
  if (/(completed|complete|success)/i.test(type)) return true;
  if (payload.status === "completed") return true;
  if (payload.transaction && payload.transaction.status === "completed") return true;
  return false;
}
