/**
 * Issue #258: `backend/src/anchor/sep12.ts` exercised as a unit. Every
 * network call is overridden; nothing here reaches the anchor.
 * Covers status read, NEEDS_INFO with fields, field submission, and
 * auto-approve of a wallet with no customer record yet.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  readCustomer,
  submitCustomerFields,
  ensureSep12Approved,
  type CustomerStatus,
  type Sep12Field,
} from "../src/anchor/sep12.js";
import { AnchorKycError, Sep12FieldValidationError, Sep12NeedsInfoError } from "../src/anchor/errors.js";

const KYC_SERVER = "https://tr-mock-anchor.fly.dev/sep12";
const TOKEN = "tok-abc123";
const ACCOUNT = "GBTESTACCOUNT1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function makeRouter(state: any) {
  return async (_url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;

    if (state.fail) {
      throw new Error("anchor unreachable");
    }

    if (_url.includes("/.well-known/stellar.toml")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => `KYC_SERVER="${KYC_SERVER}"\nWEB_AUTH_ENDPOINT="https://tr-mock-anchor.fly.dev/auth"\nANCHOR_QUOTE_SERVER="https://tr-mock-anchor.fly.dev/sep38"\nSIGNING_KEY="GDCM7BQVFI7YFRKJZW7VP2QRTGGQBZIVIMSQ3EYKPXKN2ZFOZ6RA6OFY"\n`,
      };
    }

    if (method === "GET" && _url.includes("/customer")) {
      return {
        ok: true,
        status: 200,
        json: async () => state.customerStatus ?? { status: "ACCEPTED" },
        text: async () => JSON.stringify(state.customerStatus ?? { status: "ACCEPTED" }),
      };
    }

    if (method === "PUT" && _url.includes("/customer")) {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      const calls = state.sep12SubmitCalls ?? state.submitCalls ?? [];
      state.sep12SubmitCalls = calls;
      state.submitCalls = calls;
      calls.push({ account: ACCOUNT, fields: body });
      const nextStatus = state.putStatus ?? "ACCEPTED";
      state.customerStatus = { status: nextStatus };
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: nextStatus }),
        text: async () => JSON.stringify({ status: nextStatus }),
      };
    }

    throw new Error(`unexpected URL in test: ${_url}`);
  };
}

test("readCustomer returns ACCEPTED with no fields", async () => {
  const state = { customerStatus: { status: "ACCEPTED" as const, fields: [], existing: {} }, submitCalls: [] as any[], fail: false };
  const fetchImpl = makeRouter(state);
  const customer = await readCustomer({ token: TOKEN, account: ACCOUNT }, { fetchImpl });
  assert.equal(customer.status, "ACCEPTED");
  assert.deepEqual(customer.fields, []);
  assert.deepEqual(customer.existing, {});
});

test("readCustomer returns NEEDS_INFO with field metadata and existing values", async () => {
  const state: any = {
    customerStatus: {
      status: "NEEDS_INFO",
      fields: [
        { id: "full_name", type: "text", description: "Full name", required: true },
        { id: "birth_date", type: "date", description: "Birth date", required: false },
        { id: "id_type", type: "choice", description: "ID type", required: true, options: ["passport", "drivers_license"] },
        { id: "id_scan", type: "binary", description: "ID scan", required: true },
      ],
      existing: { full_name: "Jane Doe" },
    },
    submitCalls: [],
    fail: false,
  };
  const fetchImpl = makeRouter(state);
  const customer = await readCustomer({ token: TOKEN, account: ACCOUNT }, { fetchImpl });
  assert.equal(customer.status, "NEEDS_INFO");
  assert.equal(customer.fields.length, 4);
  const f0 = customer.fields[0];
  const f2 = customer.fields[2];
  const f3 = customer.fields[3];
  assert.ok(f0);
  assert.ok(f2);
  assert.ok(f3);
  assert.equal(f0!.id, "full_name");
  assert.equal(f0!.type, "text");
  assert.equal(f0!.required, true);
  assert.equal(f2!.type, "choice");
  assert.deepEqual(f2!.options, ["passport", "drivers_license"]);
  assert.equal(f3!.type, "binary");
  assert.equal(customer.existing.full_name, "Jane Doe");
});

function needsInfoState(overrides: any = {}): any {
  return {
    customerStatus: {
      status: "NEEDS_INFO",
      fields: [
        { id: "full_name", type: "text", description: "Full name", required: true, min_length: 2, max_length: 20 },
        { id: "id_type", type: "choice", description: "ID type", required: true, options: ["passport", "drivers_license"] },
        { id: "birth_date", type: "date", description: "Birth date", required: false },
        { id: "id_scan", type: "binary", description: "ID scan", required: true },
      ],
      existing: {},
    },
    submitCalls: [] as any[],
    fail: false,
    ...overrides,
  };
}

test("submitCustomerFields sends only allow-listed fields and account to PUT /customer", async () => {
  const state = needsInfoState();
  const fetchImpl = makeRouter(state);
  await submitCustomerFields(
    { token: TOKEN, account: ACCOUNT, fields: { full_name: "Jane Doe", id_type: "passport" } },
    { fetchImpl },
  );
  assert.equal(state.submitCalls.length, 1);
  assert.equal(state.submitCalls[0].account, ACCOUNT);
  assert.equal(state.submitCalls[0].fields.account, ACCOUNT);
  assert.equal(state.submitCalls[0].fields.full_name, "Jane Doe");
  assert.equal(state.submitCalls[0].fields.id_type, "passport");
  assert.deepEqual(Object.keys(state.submitCalls[0].fields).sort(), ["account", "full_name", "id_type"]);
});

test("submitCustomerFields refuses reserved envelope overrides and never forwards them", async () => {
  for (const reserved of ["account", "memo", "id", "type"]) {
    const state = needsInfoState();
    const fetchImpl = makeRouter(state);
    await assert.rejects(
      () => submitCustomerFields(
        { token: TOKEN, account: ACCOUNT, fields: { [reserved]: "attacker", full_name: "Jane Doe" } },
        { fetchImpl },
      ),
      (error: unknown) => error instanceof Sep12FieldValidationError,
    );
    assert.equal(state.submitCalls.length, 0, `${reserved} must not reach the anchor PUT`);
  }
});

test("submitCustomerFields rejects fields the anchor did not request", async () => {
  const state = needsInfoState();
  const fetchImpl = makeRouter(state);
  await assert.rejects(
    () => submitCustomerFields({ token: TOKEN, account: ACCOUNT, fields: { nickname: "Jane" } }, { fetchImpl }),
    (error: unknown) => error instanceof Sep12FieldValidationError,
  );
  assert.equal(state.submitCalls.length, 0);
});

test("submitCustomerFields validates value type, length, date and choice before forwarding", async () => {
  const badFields: Array<Record<string, unknown>> = [
    { full_name: 123 },
    { full_name: "J" },
    { full_name: "x".repeat(21) },
    { id_type: "not_an_option" },
    { birth_date: "12/31/1990" },
    { id_scan: "data:application/pdf;base64,AAAA" },
  ];
  for (const fields of badFields) {
    const state = needsInfoState();
    const fetchImpl = makeRouter(state);
    await assert.rejects(
      () => submitCustomerFields({ token: TOKEN, account: ACCOUNT, fields: fields as Record<string, string> }, { fetchImpl }),
      (error: unknown) => error instanceof Sep12FieldValidationError,
    );
    assert.equal(state.submitCalls.length, 0);
  }
});

test("ensureSep12Approved throws AnchorKycError for PROCESSING", async () => {
  const state: any = { customerStatus: { status: "PROCESSING" }, submitCalls: [], fail: false };
  const fetchImpl = makeRouter(state);
  await assert.rejects(
    () => ensureSep12Approved({ token: TOKEN, account: ACCOUNT }, { fetchImpl }),
    (error: unknown) => error instanceof AnchorKycError,
  );
});

test("ensureSep12Approved refuses a PENDING customer that stays pending after registration", async () => {
  const state: any = { customerStatus: { status: "PENDING" }, putStatus: "PENDING", submitCalls: [], fail: false };
  const fetchImpl = makeRouter(state);
  await assert.rejects(
    () => ensureSep12Approved({ token: TOKEN, account: ACCOUNT }, { fetchImpl }),
    (error: unknown) => error instanceof AnchorKycError,
  );
  assert.equal(state.submitCalls.length, 1);
});

test("ensureSep12Approved refuses an unknown status that stays unknown after registration", async () => {
  const state: any = { customerStatus: { status: "MYSTERY" }, putStatus: "MYSTERY", submitCalls: [], fail: false };
  const fetchImpl = makeRouter(state);
  await assert.rejects(
    () => ensureSep12Approved({ token: TOKEN, account: ACCOUNT }, { fetchImpl }),
    (error: unknown) => error instanceof AnchorKycError,
  );
});

test("submitCustomerFields rejects a non-object fields payload", async () => {
  const state = needsInfoState();
  const fetchImpl = makeRouter(state);
  await assert.rejects(
    () => submitCustomerFields(
      { token: TOKEN, account: ACCOUNT, fields: ["full_name"] as unknown as Record<string, string> },
      { fetchImpl },
    ),
    (error: unknown) => error instanceof Sep12FieldValidationError,
  );
  assert.equal(state.submitCalls.length, 0);
});

test("ensureSep12Approved returns when already ACCEPTED", async () => {
  const state: any = { customerStatus: { status: "ACCEPTED" }, submitCalls: [], fail: false };
  const fetchImpl = makeRouter(state);
  await ensureSep12Approved({ token: TOKEN, account: ACCOUNT }, { fetchImpl });
  assert.equal(state.submitCalls.length, 0, "no PUT needed when already accepted");
});

test("ensureSep12Approved throws Sep12NeedsInfoError when NEEDS_INFO", async () => {
  const state: any = {
    customerStatus: {
      status: "NEEDS_INFO",
      fields: [{ id: "full_name", type: "text", description: "Full name", required: true }],
      existing: {},
    },
    submitCalls: [],
    fail: false,
  };
  const fetchImpl = makeRouter(state);
  await assert.rejects(
    () => ensureSep12Approved({ token: TOKEN, account: ACCOUNT }, { fetchImpl }),
    (error: unknown) => error instanceof Sep12NeedsInfoError,
  );
});

test("ensureSep12Approved throws AnchorKycError when REJECTED", async () => {
  const state: any = { customerStatus: { status: "REJECTED" }, submitCalls: [], fail: false };
  const fetchImpl = makeRouter(state);
  await assert.rejects(
    () => ensureSep12Approved({ token: TOKEN, account: ACCOUNT }, { fetchImpl }),
    (error: unknown) => error instanceof AnchorKycError,
  );
});

test("ensureSep12Approved auto-approves a wallet with no customer record", async () => {
  const state: any = { customerStatus: { status: "PENDING" }, sep12SubmitCalls: [] as any[], fail: false };
  const fetchImpl = makeRouter(state);
  await ensureSep12Approved({ token: TOKEN, account: ACCOUNT }, { fetchImpl });
  assert.equal(state.submitCalls.length, 1, "PUT /customer called to create the record");
});

test("ensureSep12Approved throws AnchorUnavailableError when the anchor is unreachable", async () => {
  const state: any = { customerStatus: { status: "ACCEPTED" }, submitCalls: [], fail: true };
  const fetchImpl = makeRouter(state);
  await assert.rejects(
    () => ensureSep12Approved({ token: TOKEN, account: ACCOUNT }, { fetchImpl }),
    (error: unknown) => (error as Error).message.includes("Could not reach"),
  );
});
