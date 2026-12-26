/**
 * `chain/errors.ts`'s pure helpers, tested on their own (in addition to,
 * never instead of, `chain-client.test.ts`'s coverage of the same
 * translation exercised through the client as a unit). Fixtures mirror the
 * real shape a Soroban host error message takes -- as returned by
 * `simulateTransaction`'s `error` field -- for a few conditions declared in
 * `contracts/escrow/src/error.rs` (existing discriminants 1-9 stay unchanged).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ChainContractError,
  ChainRequestError,
  CONTRACT_ERRORS,
  parseContractErrorCode,
  translateHostErrorMessage,
} from "../src/chain/errors.js";

test("backend error catalogue exactly matches Rust variants and reserves SAC codes", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const source = readFileSync(resolve(root, "contracts/escrow/src/error.rs"), "utf8");
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  const body = withoutComments.match(/pub enum Error\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(body, "Error enum must be present in error.rs");
  const rust = [...body.matchAll(/^\s*([A-Z][A-Za-z0-9_]*)\s*=\s*(\d+)\s*,/gm)].map((m) => ({
    condition: m[1],
    code: Number(m[2]),
  }));
  assert.equal(new Set(rust.map((entry) => entry.code)).size, rust.length, "Rust error discriminants must be unique");
  assert.ok(rust.every(({ code }) => !(code >= 10 && code <= 15)), "10–15 are reserved for Stellar Asset Contract errors");
  assert.deepEqual(
    [...CONTRACT_ERRORS.map(({ code, condition }) => ({ code, condition }))].sort((a, b) => a.code - b.code),
    [...rust].sort((a, b) => a.code - b.code),
  );
});

/** A realistic simulateTransaction error string: the host wraps the
 * contract's own error code in this shape, followed by a diagnostic event
 * log Soroban always attaches. */
function hostErrorMessage(code: number): string {
  return (
    `HostError: Error(Contract, #${code})\n\n` +
    "Event log (newest first):\n" +
    "   0: [Diagnostic Event] contract_call, topics:[error, Error(Contract, " +
    `#${code})], data:"escrow: rejected"\n` +
    "   1: [Contract Fn] invoking escrow contract\n"
  );
}

test("parseContractErrorCode pulls the numeric code out of a realistic host error string", () => {
  assert.equal(parseContractErrorCode(hostErrorMessage(6)), 6);
  assert.equal(parseContractErrorCode(hostErrorMessage(9)), 9);
});

test("parseContractErrorCode returns undefined when the message names no contract error", () => {
  assert.equal(parseContractErrorCode("HostError: Error(WasmVm, InvalidAction)"), undefined);
  assert.equal(parseContractErrorCode("connect ECONNREFUSED 127.0.0.1:8000"), undefined);
});

test("translateHostErrorMessage maps error.rs discriminant 6 (InvalidState)", () => {
  const error = translateHostErrorMessage(hostErrorMessage(6));
  assert.ok(error instanceof ChainContractError);
  assert.equal(error.condition, "InvalidState");
});

test("translateHostErrorMessage maps error.rs discriminant 4 (BookingNotFound)", () => {
  const error = translateHostErrorMessage(hostErrorMessage(4));
  assert.ok(error instanceof ChainContractError);
  assert.equal(error.condition, "BookingNotFound");
});

test("translateHostErrorMessage maps error.rs discriminant 9 (TooEarly)", () => {
  const error = translateHostErrorMessage(hostErrorMessage(9));
  assert.ok(error instanceof ChainContractError);
  assert.equal(error.condition, "TooEarly");
});

test("translateHostErrorMessage maps error.rs discriminant 8 (InvalidParties)", () => {
  const error = translateHostErrorMessage(hostErrorMessage(8));
  assert.ok(error instanceof ChainContractError);
  assert.equal(error.condition, "InvalidParties");
});

test("translateHostErrorMessage maps dispute error codes without shifting the old codes", () => {
  for (const [code, condition] of [[16, "InvalidDisputeOpener"], [17, "InvalidResolutionAmounts"]] as const) {
    const error = translateHostErrorMessage(hostErrorMessage(code));
    assert.ok(error instanceof ChainContractError);
    assert.equal(error.condition, condition);
  }
  const previous = translateHostErrorMessage(hostErrorMessage(9));
  assert.ok(previous instanceof ChainContractError);
  assert.equal(previous.condition, "TooEarly");
});

test("translateHostErrorMessage maps error.rs discriminant 102 (Paused)", () => {
  const error = translateHostErrorMessage(hostErrorMessage(102));
  assert.ok(error instanceof ChainContractError);
  assert.equal(error.condition, "Paused");
  assert.match(error.message, /paused/);
});

test("token-contract codes are named as token failures, while unrelated codes remain unknown", () => {
  const token = translateHostErrorMessage(hostErrorMessage(10));
  assert.ok(token instanceof ChainRequestError);
  assert.match(token.message, /Stellar Asset Contract/);
  const unknown = translateHostErrorMessage(hostErrorMessage(40));
  assert.ok(unknown instanceof ChainRequestError);
  assert.match(unknown.message, /unrecognized contract error code 40/);
});

test("translateHostErrorMessage returns a ChainRequestError for an unrecognized contract error code", () => {
  const error = translateHostErrorMessage(hostErrorMessage(42));
  assert.ok(error instanceof ChainRequestError);
  assert.ok(!(error instanceof ChainContractError));
});

test("translateHostErrorMessage returns a ChainRequestError for a non-contract host failure", () => {
  const error = translateHostErrorMessage("HostError: Error(WasmVm, InvalidAction): host invocation failed");
  assert.ok(error instanceof ChainRequestError);
});

test("ChainContractError's message names the condition, never the bare numeric code", () => {
  const error = translateHostErrorMessage(hostErrorMessage(6));
  assert.ok(error instanceof ChainContractError);
  assert.match(error.message, /InvalidState/);
  assert.doesNotMatch(error.message, /#6/);
});
