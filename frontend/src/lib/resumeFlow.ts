/** Issue #269: initialise the booking flow from the server's resume
 * descriptor. Pure mapping, unit-tested; BookingPage applies it. */
import type { ResumeDescriptor } from "../api/types";

export type ResumePhase =
  | "idle"
  | "deployed"
  | "reconciling"
  | "locked"
  | "confirming-escrow";

export interface ResumeInit {
  phase: ResumePhase;
  /** Deploy already submitted: go straight to funding, never deploy again. */
  deploySubmitted: boolean;
  /** Envelope awaiting signature, when the server stored one. */
  pendingEnvelope?: { xdr: string; kind: "deploy" | "fund" };
  /** Envelope time bounds already passed: rebuild, telling the user why. */
  envelopeExpired: boolean;
  notice?: string;
  /** Poll for confirmation. */
  confirming: boolean;
}

export function resumeInit(descriptor: ResumeDescriptor, nowSeconds: number): ResumeInit {
  const envelopeExpired =
    descriptor.deadlines.envelopeExpiresAt !== undefined &&
    descriptor.deadlines.envelopeExpiresAt <= nowSeconds;
  switch (descriptor.step) {
    case "deploy-built":
      return {
        phase: "confirming-escrow",
        deploySubmitted: false,
        pendingEnvelope:
          descriptor.envelopeXdr && !envelopeExpired
            ? { xdr: descriptor.envelopeXdr, kind: descriptor.envelopeKind ?? "deploy" }
            : undefined,
        envelopeExpired,
        notice: envelopeExpired
          ? "Your earlier signing request expired, so a fresh one will be built -- that is why you are signing again."
          : undefined,
        confirming: false,
      };
    case "deploy-submitted":
    case "fund-built":
      return { phase: "deployed", deploySubmitted: true, envelopeExpired, confirming: false };
    case "confirming":
      return {
        phase: "reconciling",
        deploySubmitted: true,
        envelopeExpired,
        notice: "Confirming your deposit on chain…",
        confirming: true,
      };
    case "locked":
      return { phase: "locked", deploySubmitted: true, envelopeExpired, confirming: false };
    case "expired":
      return {
        phase: "idle",
        deploySubmitted: false,
        envelopeExpired,
        notice: "This hold expired before the deposit was locked. No deposit was taken.",
        confirming: false,
      };
    case "declined":
      return {
        phase: "idle",
        deploySubmitted: false,
        envelopeExpired,
        notice: "The shop declined this hold. No deposit was taken.",
        confirming: false,
      };
    case "terminal":
      return { phase: "idle", deploySubmitted: true, envelopeExpired, confirming: false };
    case "hold":
    case "awaiting-payment":
      return { phase: "idle", deploySubmitted: false, envelopeExpired, confirming: false };
  }
}

export function resumeUrl(bookingId: string): string {
  return `/bookings/${encodeURIComponent(bookingId)}/resume`;
}
