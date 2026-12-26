/**
 * `chain/events.ts`'s wire decoding, tested as a unit -- no RPC call
 * anywhere. `decodeEvent` is the only code that turns a raw RPC
 * `EventResponse` into the `ChainEvent` the worker consumes, and it had no
 * coverage: every event-worker test builds a `ChainEvent` by hand, never
 * through this function. Fixtures use real `ScVal`s (`nativeToScVal`), the
 * same encoding the real contract's events use, so a mistake like reading
 * the event name from the booking-id topic slot (or vice versa) fails.
 */
import "./testConfigEnv.js";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, nativeToScVal, type rpc } from "@stellar/stellar-sdk";

import { decodeEvent, decodeEventResult, EVENT_NAMES, realFetchEvents } from "../src/chain/events.js";
import { ChainConfigError } from "../src/chain/errors.js";
import { config } from "../src/config.js";

function fakeEventResponse(options: {
  eventName: string;
  bookingIdHex: string;
  amount: bigint;
  id?: string;
  ledger?: number;
}): rpc.Api.EventResponse {
  return {
    id: options.id ?? "0000000042-0000000001",
    type: "contract",
    ledger: options.ledger ?? 42,
    ledgerClosedAt: new Date(0).toISOString(),
    transactionIndex: 1,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash: "a".repeat(64),
    topic: [
      nativeToScVal(options.eventName, { type: "symbol" }),
      nativeToScVal(Uint8Array.from(Buffer.from(options.bookingIdHex, "hex")), { type: "bytes" }),
    ],
    value: nativeToScVal(options.amount, { type: "i128" }),
  };
}

test("decodeEvent decodes a real event: name from topic[0], booking id from topic[1], amount from value", () => {
  const bookingIdHex = randomBytes(16).toString("hex");
  const raw = fakeEventResponse({ eventName: "locked", bookingIdHex, amount: 1234567890n, id: "evt-1", ledger: 55 });
  const decoded = decodeEvent(raw);
  assert.deepEqual(decoded.kind === "decoded" ? decoded.event : undefined, {
    id: "evt-1",
    ledger: 55,
    bookingId: bookingIdHex,
    eventType: "locked",
    amount: "1234567890",
    schemaVersion: 0,
  });
});

test("decodeEvent does not swap topic[0] and topic[1]: the booking id it returns is topic[1]'s, not topic[0]'s", () => {
  const bookingIdHex = randomBytes(16).toString("hex");
  const raw = fakeEventResponse({ eventName: "released", bookingIdHex, amount: 1n });
  const decoded = decodeEvent(raw);
  assert.equal(decoded.kind === "decoded" ? decoded.event.eventType : undefined, "released");
  assert.equal(decoded.kind === "decoded" ? decoded.event.bookingId : undefined, bookingIdHex);
  // A topic swap would make topic[0] the (non-symbol) booking-id bytes,
  // which isEventName rejects -- so decodeEvent would return undefined
  // instead of a mismatched pair. Assert the positive case explicitly:
  // the decoded bookingId must come from topic[1], not equal the event name.
  assert.notEqual(decoded.kind === "decoded" ? decoded.event.bookingId : undefined, decoded.kind === "decoded" ? decoded.event.eventType : undefined);
});

test("decodeEvent round-trips an i128-max amount as an identical string", () => {
  const bookingIdHex = randomBytes(16).toString("hex");
  const raw = fakeEventResponse({
    eventName: "forfeited",
    bookingIdHex,
    amount: 170141183460469231731687303715884105727n,
  });
  const decoded = decodeEvent(raw);
  assert.equal(decoded.kind === "decoded" ? decoded.event.amount : undefined, "170141183460469231731687303715884105727");
  assert.equal(decoded.kind === "decoded" ? decoded.event.eventType : undefined, "forfeited");
});

test("decodeEvent recognizes dispute event names and their amount payloads", () => {
  for (const name of ["dispute_opened", "dispute_withdrawn", "dispute_resolved"] as const) {
    assert.ok(EVENT_NAMES.includes(name));
    const bookingIdHex = randomBytes(16).toString("hex");
    const decoded = decodeEvent(fakeEventResponse({ eventName: name, bookingIdHex, amount: 7n }));
    assert.equal(decoded.kind === "decoded" ? decoded.event.eventType : undefined, name);
    assert.equal(decoded.kind === "decoded" ? decoded.event.bookingId : undefined, bookingIdHex);
    assert.equal(decoded.kind === "decoded" ? decoded.event.amount : undefined, "7");
  }
});

test("decodeEvent tags an event whose topic[0] is not recognized", () => {
  const bookingIdHex = randomBytes(16).toString("hex");
  const raw = fakeEventResponse({ eventName: "not_a_real_event", bookingIdHex, amount: 1n });
  assert.equal(decodeEvent(raw).kind, "unknown-name");
  assert.equal(decodeEventResult(raw).kind, "unknown-name");
});

test("decodeEvent tags malformed topic count, booking id length, and payload without throwing", () => {
  const raw = fakeEventResponse({ eventName: "locked", bookingIdHex: randomBytes(16).toString("hex"), amount: 1n });
  raw.topic = [raw.topic[0]!];
  assert.equal(decodeEventResult(raw).kind, "malformed");

  const shortId = fakeEventResponse({ eventName: "locked", bookingIdHex: randomBytes(15).toString("hex"), amount: 1n });
  assert.equal(decodeEventResult(shortId).kind, "malformed");

  const wrongPayload = fakeEventResponse({ eventName: "locked", bookingIdHex: randomBytes(16).toString("hex"), amount: 1n });
  wrongPayload.value = nativeToScVal("not-an-integer", { type: "string" });
  assert.equal(decodeEventResult(wrongPayload).kind, "malformed");

  const noTopics = fakeEventResponse({ eventName: "locked", bookingIdHex: randomBytes(16).toString("hex"), amount: 1n });
  noTopics.topic = [];
  assert.equal(decodeEventResult(noTopics).kind, "malformed");
});

function fakeV1EventResponse(options: {
  eventName: string;
  bookingIdHex: string;
  amount: bigint;
  state?: string;
  client?: string;
  professional?: string;
  token?: string;
  timestamp?: bigint;
  version?: string;
  contractId?: string;
  id?: string;
  ledger?: number;
}): rpc.Api.EventResponse {
  const client = options.client ?? Keypair.random().publicKey();
  const professional = options.professional ?? Keypair.random().publicKey();
  const token = options.token ?? Address.contract(randomBytes(32)).toString();
  const payload = {
    amount: options.amount,
    state: options.state ?? "Locked",
    client,
    professional,
    token,
    timestamp: options.timestamp ?? 1_767_225_600n,
  };
  return {
    id: options.id ?? "0000000042-0000000001",
    type: "contract",
    ledger: options.ledger ?? 42,
    ledgerClosedAt: new Date(0).toISOString(),
    transactionIndex: 1,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash: "a".repeat(64),
    contractId: options.contractId as unknown as rpc.Api.EventResponse["contractId"],
    topic: [
      nativeToScVal(options.eventName, { type: "symbol" }),
      nativeToScVal(options.version ?? "v1", { type: "symbol" }),
      nativeToScVal(Uint8Array.from(Buffer.from(options.bookingIdHex, "hex")), { type: "bytes" }),
    ],
    value: nativeToScVal(payload),
  };
}

test("decodeEvent decodes a schema-v1 structured event into the same ChainEvent shape with optional fields", () => {
  const bookingIdHex = randomBytes(16).toString("hex");
  const client = Keypair.random().publicKey();
  const professional = Keypair.random().publicKey();
  const token = Address.contract(randomBytes(32)).toString();
  const raw = fakeV1EventResponse({
    eventName: "released",
    bookingIdHex,
    amount: 250_000_000n,
    state: "Released",
    client,
    professional,
    token,
    timestamp: 1_767_312_000n,
    id: "evt-v1",
    ledger: 77,
  });
  const decoded = decodeEvent(raw);
  assert.equal(decoded.kind === "decoded" ? decoded.event.eventType : undefined, "released");
  assert.equal(decoded.kind === "decoded" ? decoded.event.bookingId : undefined, bookingIdHex);
  assert.equal(decoded.kind === "decoded" ? decoded.event.amount : undefined, "250000000");
  assert.equal(decoded.kind === "decoded" ? decoded.event.schemaVersion : undefined, 1);
  assert.equal(decoded.kind === "decoded" ? decoded.event.state : undefined, "released");
  assert.equal(decoded.kind === "decoded" ? decoded.event.client : undefined, client);
  assert.equal(decoded.kind === "decoded" ? decoded.event.professional : undefined, professional);
  assert.equal(decoded.kind === "decoded" ? decoded.event.token : undefined, token);
  assert.equal(decoded.kind === "decoded" ? decoded.event.timestamp : undefined, 1_767_312_000);
});

test("decodeEvent skips an event with an unknown future schema version rather than throwing", () => {
  const bookingIdHex = randomBytes(16).toString("hex");
  const raw = fakeV1EventResponse({
    eventName: "locked",
    bookingIdHex,
    amount: 1n,
    version: "v2",
  });
  assert.equal(decodeEvent(raw).kind, "malformed");
});

test("decodeEvent skips an event from another contract that reuses Pactly topic names", () => {
  const bookingIdHex = randomBytes(16).toString("hex");
  const pactly = Address.contract(randomBytes(32)).toString();
  const other = Address.contract(randomBytes(32)).toString();
  const raw = fakeEventResponse({ eventName: "locked", bookingIdHex, amount: 1n });
  raw.contractId = other as unknown as rpc.Api.EventResponse["contractId"];
  assert.equal(decodeEvent(raw, pactly).kind, "ignored");
});

test("realFetchEvents refuses before constructing the RPC server when ESCROW_CONTRACT_ID is empty", () => {
  const original = config.escrowContractId;
  config.escrowContractId = "";
  try {
    assert.throws(() => realFetchEvents(), ChainConfigError);
  } finally {
    config.escrowContractId = original;
  }
});
