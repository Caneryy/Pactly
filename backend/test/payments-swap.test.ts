/**
 * Issue #257: `payments/swap.ts` exercised as a unit. Every network stage
 * (the strict-receive path finder and the account loader) is overridden, so
 * nothing here ever reaches Horizon or Soroban RPC. Covers the swap quote's
 * slippage ceiling, the no-path/stale-path branches, and the single
 * self-directed strict-receive operation the swap builds.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Asset, Keypair, Operation, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";

import {
  applySlippage,
  buildSwapTransaction,
  pickBestPath,
  quoteSwap,
  type DiscoveredPath,
  type SwapPathFinder,
  type SwapQuote,
} from "../src/payments/swap.js";

const USDC_ISSUER = Keypair.random().publicKey();
const USDC = new Asset("USDC", USDC_ISSUER);
const XLM = Asset.native();
const SOURCE = Keypair.random().publicKey();

function makeQuote(overrides: Partial<SwapQuote> = {}): SwapQuote {
  return {
    sourceAsset: XLM,
    destinationAsset: USDC,
    destinationAmount: "14000000000",
    maxSendAmount: "14000000000",
    path: [],
    expiresAt: Math.floor(Date.now() / 1000) + 300,
    ...overrides,
  };
}

function makeFinder(records: DiscoveredPath[]): SwapPathFinder {
  return async () => ({ records });
}

test("buildSwapTransaction builds a single self-directed strict-receive operation", async () => {
  const getAccount = async (publicKey: string) => {
    assert.equal(publicKey, SOURCE);
    return new Account(publicKey, "5");
  };

  const quote = makeQuote();
  const result = await buildSwapTransaction(
    {
      sourceAddress: SOURCE,
      sendAsset: XLM,
      destAsset: USDC,
      destAmount: "14000000000",
      quote,
    },
    { getAccount },
  );

  assert.ok(result.unsignedXdr.length > 0);
  assert.match(result.txHash, /^[0-9a-f]{64}$/);
  assert.equal(result.maxSendAmount, "14000000000");

  const tx = TransactionBuilder.fromXDR(result.unsignedXdr, "Test SDF Network ; September 2015") as Transaction;
  assert.equal(tx.operations.length, 1);
  const op = tx.operations[0] as Operation.PathPaymentStrictReceive;
  assert.equal(op.type, "pathPaymentStrictReceive");
  assert.equal(op.sendAsset.code, XLM.code, "send asset is the client's held asset");
  assert.equal(op.destAsset.code, "USDC");
  assert.equal(op.destination, SOURCE, "self-directed: source and destination are the client");
  assert.equal(op.sendMax, "1400.0000000");
  assert.equal(op.destAmount, "1400.0000000");
});

test("buildSwapTransaction refuses a non-integer amount before ever loading the account", async () => {
  await assert.rejects(
    () =>
      buildSwapTransaction(
        {
          sourceAddress: SOURCE,
          sendAsset: XLM,
          destAsset: USDC,
          destAmount: "14.5",
          quote: makeQuote(),
        },
        {
          getAccount: async () => {
            throw new Error("getAccount should not have been called");
          },
        },
      ),
    TypeError,
  );
});

test("quoteSwap picks the cheapest path and pads sourceAmount by the slippage ceiling", async () => {
  const finder = makeFinder([
    { sourceAmount: "25000000", destinationAmount: "14000000000", path: [] },
    { sourceAmount: "20000000", destinationAmount: "14000000000", path: [] },
    { sourceAmount: "30000000", destinationAmount: "14000000000", path: [XLM] },
  ]);
  const quote = await quoteSwap(finder, {
    sourceAssets: [XLM],
    destinationAsset: USDC,
    destinationAmount: "14000000000",
  });
  assert.ok(quote);
  assert.equal(quote!.maxSendAmount, "20100000", "20000000 + 0.5% slippage = 20100000");
  assert.equal(quote!.destinationAmount, "14000000000");
  assert.equal(quote!.sourceAsset.code, XLM.code);
});

test("quoteSwap returns undefined when Horizon returns no paths", async () => {
  const finder = makeFinder([]);
  const quote = await quoteSwap(finder, {
    sourceAssets: [XLM],
    destinationAsset: USDC,
    destinationAmount: "14000000000",
  });
  assert.equal(quote, undefined, "no convertible path means no quote");
});

test("quoteSwap returns undefined when the path finder fails (stale/unavailable)", async () => {
  const finder: SwapPathFinder = async () => {
    throw new Error("Horizon unreachable");
  };
  const quote = await quoteSwap(finder, {
    sourceAssets: [XLM],
    destinationAsset: USDC,
    destinationAmount: "14000000000",
  });
  assert.equal(quote, undefined, "a failed path search yields no quote, never throws");
});

test("quoteSwap rejects paths that do not deliver the exact destination amount", async () => {
  const finder = makeFinder([
    { sourceAmount: "20000000", destinationAmount: "9000000000", path: [] },
    { sourceAmount: "20000000", destinationAmount: "14000000000", path: [] },
  ]);
  const quote = await quoteSwap(finder, {
    sourceAssets: [XLM],
    destinationAsset: USDC,
    destinationAmount: "14000000000",
  });
  assert.ok(quote);
  assert.equal(quote!.destinationAmount, "14000000000");
});

test("pickBestPath prefers the lowest sourceAmount and breaks ties by fewer hops", () => {
  const paths: DiscoveredPath[] = [
    { sourceAmount: "30000000", destinationAmount: "14000000000", path: [XLM, USDC] },
    { sourceAmount: "20000000", destinationAmount: "14000000000", path: [XLM] },
    { sourceAmount: "20000000", destinationAmount: "14000000000", path: [] },
  ];
  const best = pickBestPath(paths, "14000000000");
  assert.ok(best);
  assert.equal(best.sourceAmount, "20000000");
  assert.equal(best.path.length, 0, "tie on price -> fewest hops wins");
});

test("pickBestPath returns undefined for an empty list", () => {
  assert.equal(pickBestPath([], "14000000000"), undefined);
});

test("applySlippage rounds sourceAmount up by the slippage ceiling", () => {
  assert.equal(applySlippage("20000000", 50), "20100000", "20000000 + 0.5% = 20100000");
  assert.equal(applySlippage("10000000", 10000), "20000000", "100% slippage doubles");
  assert.equal(applySlippage("1", 50), "2", "sub-stroop amounts round up to at least one");
});
