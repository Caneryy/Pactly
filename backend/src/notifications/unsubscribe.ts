/** Issue #278: signed unsubscribe links. Kept apart from `repository.ts`
 * because it needs the signing secret from `config`, and the queue storage
 * is loaded by the database layer, which must not require configuration. */
import { createHmac, timingSafeEqual } from "node:crypto";

import { config } from "../config.js";
import { NOTIFICATION_KINDS, type NotificationKindValue } from "../db/schema.js";

function unsubscribeSecret(): Uint8Array {
  return new TextEncoder().encode(`pactly-notification-unsubscribe:${config.pactlyAuthSigningSecret}`);
}

export function signUnsubscribeToken(walletAddress: string, kind: NotificationKindValue): string {
  const payload = Buffer.from(JSON.stringify({ wallet: walletAddress, kind }), "utf8").toString("base64url");
  const signature = createHmac("sha256", unsubscribeSecret()).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export interface VerifiedUnsubscribe {
  walletAddress: string;
  kind: NotificationKindValue;
}

export function verifyUnsubscribeToken(token: string): VerifiedUnsubscribe | undefined {
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return undefined;
  const expected = createHmac("sha256", unsubscribeSecret()).update(payload).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, "base64url");
  } catch {
    return undefined;
  }
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      wallet?: unknown;
      kind?: unknown;
    };
    if (typeof parsed.wallet !== "string" || typeof parsed.kind !== "string") return undefined;
    if (!(NOTIFICATION_KINDS as readonly string[]).includes(parsed.kind)) return undefined;
    return { walletAddress: parsed.wallet, kind: parsed.kind as NotificationKindValue };
  } catch {
    return undefined;
  }
}

export function buildUnsubscribeUrl(walletAddress: string, kind: NotificationKindValue, baseUrl = ""): string {
  const token = signUnsubscribeToken(walletAddress, kind);
  return `${baseUrl}/notifications/unsubscribe?token=${encodeURIComponent(token)}`;
}
