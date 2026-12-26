import assert from "node:assert/strict";
import { test } from "node:test";

import { tryToUsdcSmallestUnit } from "./money.js";
import { splitTryToAmounts } from "./splitResolution.js";

/** 48.5410 TRY per 1 USDC, the shape `GET /rate` returns. */
const RATE = "48.5410";

test("splitTryToAmounts converts both lira sides to smallest units", () => {
  const client = tryToUsdcSmallestUnit("242.71", RATE);
  const provider = tryToUsdcSmallestUnit("242.70", RATE);
  assert.ok(client && provider);
  const deposit = (BigInt(client) + BigInt(provider)).toString();

  const result = splitTryToAmounts(deposit, "242.71", "242.70", RATE);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.amounts.clientAmount, client);
    assert.equal(result.amounts.providerAmount, provider);
  }
});

test("splitTryToAmounts rejects a sum that is one unit off the deposit", () => {
  const client = tryToUsdcSmallestUnit("242.71", RATE);
  const provider = tryToUsdcSmallestUnit("242.70", RATE);
  assert.ok(client && provider);
  const oneUnitShort = (BigInt(client) + BigInt(provider) - 1n).toString();

  const result = splitTryToAmounts(oneUnitShort, "242.71", "242.70", RATE);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.error, /add up to the deposit/);
  }
});

test("splitTryToAmounts rejects a missing or unparseable amount", () => {
  const result = splitTryToAmounts("100000000", "242.71", "", RATE);
  assert.equal(result.ok, false);
});

test("splitTryToAmounts accepts a zero side", () => {
  const provider = tryToUsdcSmallestUnit("485.41", RATE);
  assert.ok(provider);
  const result = splitTryToAmounts(provider, "0", "485.41", RATE);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.amounts.clientAmount, "0");
  }
});
