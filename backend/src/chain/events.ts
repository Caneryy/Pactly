/**
 * Reads and decodes the escrow contract's money events off the Soroban RPC
 * `getEvents` method. This is the only module that knows the wire shapes
 * `contracts/escrow/src/events.rs` promises -- the original
 * `(name, booking_id)` + bare `amount` layout, and schema `v1`'s
 * `(name, "v1", booking_id)` + structured payload -- so `event-worker.ts`
 * never touches an `ScVal`.
 */
import { rpc, scValToNative } from "@stellar/stellar-sdk";

import { config } from "../config.js";
import { ChainConfigError } from "./errors.js";
import { createRpcServer } from "./rpcServer.js";

/** The five, and only five, names the contract ever emits. */
/** All contract event names, including dispute transitions. */
export const EVENT_NAMES = [
  "locked", "released", "refunded", "cancelled", "forfeited",
  "dispute_opened", "dispute_withdrawn", "dispute_resolved",
] as const;
export type EventName = (typeof EVENT_NAMES)[number];

/** Resulting on-chain booking state carried by a schema-v1 payload. */
export const BOOKING_STATES = ["locked", "released", "refunded"] as const;
export type BookingEventState = (typeof BOOKING_STATES)[number];

/** Schema version topic of the structured layout. The original layout has no
 * version topic and is treated as schema 0. */
export const EVENT_SCHEMA_V1 = "v1";

function isEventName(value: unknown): value is EventName {
  return typeof value === "string" && (EVENT_NAMES as readonly string[]).includes(value);
}

/** One decoded contract event, already stripped of `ScVal` -- `bookingId`
 * as the 32-hex-character shape `db/schema.ts` stores, `amount` as an
 * integer string (AD-7), never a `number` or a float.
 *
 * Fields after `amount` are present on the schema-v1 layout and absent on
 * the original single-value layout, so one `ChainEvent` covers both. */
export interface ChainEvent {
  /** The RPC event's own id -- opaque, kept for traceability only; the
   * dedupe key is `(bookingId, eventType)`, not this. */
  id: string;
  ledger: number;
  bookingId: string;
  eventType: EventName;
  amount: string;
  /** `0` for the original single-value layout, `1` for schema `v1`. */
  schemaVersion?: number;
  state?: BookingEventState;
  client?: string;
  professional?: string;
  token?: string;
  /** UTC epoch seconds: `cancel_deadline` on `locked`, ledger time otherwise. */
  timestamp?: number;
}

export interface ChainEventAnomaly {
  id: string;
  ledger: number;
  reason: "unknown-name" | "malformed";
  bookingId?: string;
}

export interface FetchEventsResult {
  events: ChainEvent[];
  anomalies?: ChainEventAnomaly[];
  /** Always present, even for an empty batch -- `getEvents` advances the
   * retention window's cursor regardless of whether anything matched. */
  cursor: string;
}

/** The event worker's one seam onto the network: given the last processed
 * cursor (`undefined` on a first run), returns the next batch and the
 * cursor to resume from. Defaults to the real RPC call. */
export type FetchEvents = (cursor: string | undefined) => Promise<FetchEventsResult>;

function bookingIdHex(value: unknown): string | undefined {
  if (value instanceof Uint8Array) {
    if (value.byteLength !== 16) return undefined;
    return Buffer.from(value).toString("hex");
  }
  if (Buffer.isBuffer(value)) {
    if (value.byteLength !== 16) return undefined;
    return value.toString("hex");
  }
  return undefined;
}

function amountString(value: unknown): string | undefined {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return value;
  return undefined;
}

function timestampSeconds(value: unknown): number | undefined {
  if (typeof value === "bigint") {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : undefined;
  }
  if (typeof value === "number" && Number.isInteger(value)) return value;
  return undefined;
}

function addressString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function bookingState(value: unknown): BookingEventState | undefined {
  if (value === 0 || value === 0n || value === "Locked" || value === "locked") return "locked";
  if (value === 1 || value === 1n || value === "Released" || value === "released") return "released";
  if (value === 2 || value === 2n || value === "Refunded" || value === "refunded") return "refunded";
  if (Array.isArray(value) && value.length > 0) return bookingState(value[0]);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("tag" in record) return bookingState(record.tag);
    const keys = Object.keys(record);
    if (keys.length === 1) return bookingState(keys[0]);
  }
  return undefined;
}

function payloadField(payload: Record<string, unknown>, key: string): unknown {
  if (key in payload) return payload[key];
  return undefined;
}

function contractIdOf(raw: rpc.Api.EventResponse): string | undefined {
  const id = raw.contractId as unknown;
  if (!id) return undefined;
  if (typeof id === "string") return id;
  if (
    typeof id === "object" &&
    id !== null &&
    "contractId" in id &&
    typeof (id as { contractId: unknown }).contractId === "function"
  ) {
    return (id as { contractId: () => string }).contractId();
  }
  if (typeof id === "object" && id !== null && "toString" in id) {
    const text = String(id);
    return text.startsWith("C") ? text : undefined;
  }
  return undefined;
}

function decodeOldLayout(
  raw: rpc.Api.EventResponse,
  name: EventName,
): ChainEvent | undefined {
  if (raw.topic.length !== 2) return undefined;
  const bookingId = bookingIdHex(scValToNative(raw.topic[1] as NonNullable<(typeof raw.topic)[1]>));
  const amount = amountString(scValToNative(raw.value));
  if (!bookingId || amount === undefined) return undefined;
  return {
    id: raw.id,
    ledger: raw.ledger,
    bookingId,
    eventType: name,
    amount,
    schemaVersion: 0,
  };
}

function decodeV1Layout(
  raw: rpc.Api.EventResponse,
  name: EventName,
): ChainEvent | undefined {
  if (raw.topic.length !== 3) return undefined;
  const bookingId = bookingIdHex(scValToNative(raw.topic[2] as NonNullable<(typeof raw.topic)[2]>));
  const payload = scValToNative(raw.value);
  if (!bookingId || payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const amount = amountString(payloadField(record, "amount"));
  if (amount === undefined) return undefined;

  const decoded: ChainEvent = {
    id: raw.id,
    ledger: raw.ledger,
    bookingId,
    eventType: name,
    amount,
    schemaVersion: 1,
  };

  const state = bookingState(payloadField(record, "state"));
  if (state) decoded.state = state;
  const client = addressString(payloadField(record, "client"));
  if (client) decoded.client = client;
  const professional = addressString(payloadField(record, "professional"));
  if (professional) decoded.professional = professional;
  const token = addressString(payloadField(record, "token"));
  if (token) decoded.token = token;
  const timestamp = timestampSeconds(payloadField(record, "timestamp"));
  if (timestamp !== undefined) decoded.timestamp = timestamp;
  return decoded;
}

/** Exported so `decodeEvent` -- the only code that turns a raw RPC event
 * into a tagged decoded/anomaly/ignored result -- can be unit-tested on its
 * own, with hand-built `ScVal`s, never a real RPC round trip.
 *
 * `expectedContractId` defaults to the configured escrow id. When that id
 * is set, an event from any other contract is ignored even if it reuses
 * Pactly's topic names. Unknown event names and malformed payloads are
 * surfaced as compact anomalies, never thrown, so one bad event cannot
 * stall a page. */
export function decodeEvent(
  raw: rpc.Api.EventResponse,
  expectedContractId: string = config.escrowContractId,
): DecodeEventResult {
  return decodeEventResult(raw, expectedContractId);
}

export type DecodeEventResult =
  | { kind: "decoded"; event: ChainEvent }
  | { kind: "unknown-name"; anomaly: ChainEventAnomaly }
  | { kind: "malformed"; anomaly: ChainEventAnomaly }
  | { kind: "ignored" };

export function decodeEventResult(
  raw: rpc.Api.EventResponse,
  expectedContractId: string = config.escrowContractId,
): DecodeEventResult {
  const anomaly = (reason: "unknown-name" | "malformed", bookingId?: string): DecodeEventResult => ({
    kind: reason,
    anomaly: { id: raw.id, ledger: raw.ledger, reason, ...(bookingId ? { bookingId } : {}) },
  });
  try {
    if (!raw.topic || raw.topic.length < 1) return anomaly("malformed");

    const eventContractId = contractIdOf(raw);
    if (expectedContractId && eventContractId && eventContractId !== expectedContractId) {
      return { kind: "ignored" };
    }
    if (expectedContractId && !eventContractId) {
      // A configured decoder must see the emitting contract. Tests that
      // build events by hand leave `ESCROW_CONTRACT_ID` empty, so they
      // still decode without a contract id on the fixture.
      return { kind: "ignored" };
    }

    const topic0 = scValToNative(raw.topic[0] as NonNullable<(typeof raw.topic)[0]>);
    if (typeof topic0 !== "string" || !isEventName(topic0)) return anomaly("unknown-name");

    if (raw.topic.length === 2) {
      const event = decodeOldLayout(raw, topic0);
      return event ? { kind: "decoded", event } : anomaly("malformed", bookingIdHex(scValToNative(raw.topic[1] as NonNullable<(typeof raw.topic)[1]>)));
    }

    const version = scValToNative(raw.topic[1] as NonNullable<(typeof raw.topic)[1]>);
    if (version === EVENT_SCHEMA_V1) {
      const event = decodeV1Layout(raw, topic0);
      return event ? { kind: "decoded", event } : anomaly("malformed", bookingIdHex(scValToNative(raw.topic[2] as NonNullable<(typeof raw.topic)[2]>)));
    }
    // Unknown future schema is malformed from this worker's perspective.
    return anomaly("malformed", raw.topic.length >= 3
      ? bookingIdHex(scValToNative(raw.topic[2] as NonNullable<(typeof raw.topic)[2]>))
      : undefined);
  } catch {
    return anomaly("malformed");
  }
}

/**
 * The real implementation: pages `getEvents` for `contractId`'s events,
 * starting from `cursor` when given, or `startLedger` on a first run.
 *
 * `startLedger` has no configured source yet -- the contract is not
 * deployed, so no deployment ledger exists to seed it with. A later story
 * (once `ESCROW_CONTRACT_ID` is real) supplies the ledger the contract was
 * deployed at; until then this exists so the shape is right; it is never
 * called by anything in this story's own tests.
 */
export function defaultFetchEvents(
  server: rpc.Server,
  contractId: string,
  startLedger = 0,
  limit = 100,
): FetchEvents {
  return async (cursor) => {
    const request: rpc.Api.GetEventsRequest = cursor
      ? { filters: [{ type: "contract", contractIds: [contractId] }], cursor, limit }
      : { filters: [{ type: "contract", contractIds: [contractId] }], startLedger, limit };
    const response = await server.getEvents(request);
    const events: ChainEvent[] = [];
    const anomalies: ChainEventAnomaly[] = [];
    for (const raw of response.events) {
      const decoded = decodeEvent(raw, contractId);
      if (decoded.kind === "decoded") events.push(decoded.event);
      else if (decoded.kind !== "ignored") anomalies.push(decoded.anomaly);
    }
    return { events, anomalies, cursor: response.cursor };
  };
}

/** `fetchEvents` bound to `config`'s RPC url and contract id -- what the
 * real process wires the event worker to. Never constructed by a test. */
export function realFetchEvents(): FetchEvents {
  if (!config.escrowContractId) {
    // Refuse before constructing the RPC server -- that itself makes no
    // network call, but should not be reached either, for the same reason
    // `chain/client.ts`'s `invoke` refuses before its own network stages:
    // name the setup step instead of failing deeper in, against a
    // contract id that was never configured.
    throw new ChainConfigError(
      "ESCROW_CONTRACT_ID is empty. Deploy the escrow contract and set ESCROW_CONTRACT_ID " +
        "before starting the event worker (see `npm run setup:testnet`).",
    );
  }
  const server = createRpcServer(config.sorobanRpcUrl);
  return defaultFetchEvents(server, config.escrowContractId);
}
