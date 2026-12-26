/**
 * Issue #257: `payments/swap.ts` exercised as a unit. Every network stage
 * (the strict-receive path finder and the account loader) is overridden, so
 * nothing here ever reaches Horizon or Soroban RPC. Covers the configured
 * Horizon URL, decimal/BigInt boundary conversion, multi-asset source
 * selection, reserve/open-offer accounting, the swap quote's slippage
 * ceiling, the no-path/stale-path branches, and the single self-directed
 * strict-receive operation the swap builds.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Asset, Keypair, Operation, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import type { Horizon } from "@stellar/stellar-sdk";

import { config } from "../src/config.js";
import {
  applySlippage,
  buildSwapTransaction,
  decimalToSmallestUnit,
  defaultPathFinder,
  defaultPathFinderHorizonUrl,
  minimumNativeReserveStroops,
  pickBestPath,
  quoteSwap,
  smallestUnitToStellarAmount,
  spendableBalances,
  type DiscoveredPath,
  type SwapPathFinder,
  type SwapQuote,
} from "../src/payments/swap.js";

const USDC_ISSUER = Keypair.random().publicKey();
const USDC = new Asset("USDC", USDC_ISSUER);
const EUR_ISSUER = Keypair.random().publicKey();
const EUR = new Asset("EUR", EUR_ISSUER);
const XLM = Asset.native();
const SOURCE = Keypair.random().publicKey();

function makeQuote(overrides: Partial<SwapQuote> = {}): SwapQuote {
  return {
    sourceAsset: XLM,
    destinationAsset: USDC,
    destinationAmount: "14000000000",
    sourceAmount: "14000000000",
    maxSendAmount: "14000000000",
    path: [],
    expiresAt: Math.floor(Date.now() / 1000) + 300,
    ...overrides,
  };
}

function makeFinder(records: DiscoveredPath[]): SwapPathFinder {
  return async () => ({ records });
}

test("defaultPathFinder points at the configured Horizon URL, never the Soroban RPC URL", () => {
  assert.equal(defaultPathFinderHorizonUrl(), config.horizonUrl);
  assert.notEqual(config.horizonUrl, config.sorobanRpcUrl);
  assert.equal(config.horizonUrl, "https://horizon-testnet.stellar.org");
});

test("defaultPathFinder sends a decimal destination amount and parses Horizon's decimal strings safely", async () => {
  const record = {
    source_asset_type: "credit_alphanum4",
    source_asset_code: "EUR",
    source_asset_issuer: EUR_ISSUER,
    source_amount: "20.5000000",
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: "USDC",
    destination_asset_issuer: USDC_ISSUER,
    destination_amount: "14.0000000",
    path: [],
  };
  let seenDestinationAmount: string | undefined;
  let seenSourceAssets: Asset[] | undefined;
  const server = {
    strictReceivePaths(sourceAssets: Asset[], _destinationAsset: Asset, destinationAmount: string) {
      seenSourceAssets = sourceAssets;
      seenDestinationAmount = destinationAmount;
      return {
        async call() {
          return { records: [record] };
        },
      };
    },
  } as unknown as Pick<Horizon.Server, "strictReceivePaths">;

  const finder = defaultPathFinder({ server });
  const response = await finder({
    sourceAssets: [XLM, EUR],
    destinationAsset: USDC,
    destinationAmount: "140000000",
  });

  assert.equal(seenDestinationAmount, "14.0000000", "Horizon receives decimal units, not smallest-unit integers");
  assert.deepEqual(seenSourceAssets, [XLM, EUR]);
  assert.equal(response.records.length, 1);
  assert.equal(response.records[0]!.sourceAmount, "205000000", "Horizon decimal parsed to smallest units");
  assert.equal(response.records[0]!.destinationAmount, "140000000");
  assert.equal(response.records[0]!.sourceAsset?.code, "EUR");
  assert.equal(response.records[0]!.sourceAsset?.issuer, EUR_ISSUER);
});

test("defaultPathFinder skips malformed Horizon decimal records instead of throwing BigInt errors", async () => {
  const server = {
    strictReceivePaths() {
      return {
        async call() {
          return {
            records: [
              { source_asset_type: "native", source_amount: "not-a-number", destination_amount: "14.0000000", path: [] },
              { source_asset_type: "native", source_amount: "20.0000000", destination_amount: "bad", path: [] },
              { source_asset_type: "native", source_amount: "20.0000000", destination_amount: "14.0000000", path: [] },
            ],
          };
        },
      };
    },
  } as unknown as Pick<Horizon.Server, "strictReceivePaths">;

  const response = await defaultPathFinder({ server })({
    sourceAssets: [XLM],
    destinationAsset: USDC,
    destinationAmount: "140000000",
  });
  assert.equal(response.records.length, 1);
  assert.equal(response.records[0]!.sourceAmount, "200000000");
});

test("decimalToSmallestUnit and smallestUnitToStellarAmount convert exactly and never throw on bad input", () => {
  assert.equal(decimalToSmallestUnit("20.0000000"), "200000000");
  assert.equal(decimalToSmallestUnit("0.0000001"), "1");
  assert.equal(decimalToSmallestUnit("0"), "0");
  assert.equal(decimalToSmallestUnit("12.34567890"), undefined, "more than seven decimals is malformed");
  assert.equal(decimalToSmallestUnit("12.3456789"), "123456789");
  assert.equal(decimalToSmallestUnit("abc"), undefined);
  assert.equal(decimalToSmallestUnit(undefined), undefined);
  assert.equal(smallestUnitToStellarAmount("205000000"), "20.5000000");
  assert.throws(() => smallestUnitToStellarAmount("14.5"), TypeError);
});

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
  assert.equal(quote!.sourceAmount, "20000000");
  assert.equal(quote!.destinationAmount, "14000000000");
  assert.equal(quote!.sourceAsset.code, XLM.code);
});

test("quoteSwap uses the source asset of the chosen path, not sourceAssets[0]", async () => {
  const finder = makeFinder([
    // Native XLM path is available but more expensive.
    { sourceAmount: "90000000", destinationAmount: "14000000000", path: [], sourceAsset: XLM },
    // EUR path is the cheapest and must be selected as the source asset.
    { sourceAmount: "15000000", destinationAmount: "14000000000", path: [], sourceAsset: EUR },
  ]);
  const quote = await quoteSwap(finder, {
    sourceAssets: [XLM, EUR],
    destinationAsset: USDC,
    destinationAmount: "14000000000",
  });
  assert.ok(quote);
  assert.equal(quote!.sourceAsset.code, "EUR", "source asset follows the chosen path");
  assert.equal(quote!.sourceAsset.issuer, EUR_ISSUER);
  assert.equal(quote!.maxSendAmount, "15075000");
});

test("quoteSwap drops a path whose slippage-padded send exceeds the spendable balance", async () => {
  const finder = makeFinder([
    { sourceAmount: "20000000", destinationAmount: "14000000000", path: [], sourceAsset: XLM },
  ]);
  const tooSmall = await quoteSwap(finder, {
    sourceAssets: [XLM],
    destinationAsset: USDC,
    destinationAmount: "14000000000",
    availableBalances: { native: "20000000" },
  });
  assert.equal(tooSmall, undefined, "max send 20100000 exceeds 20000000 spendable");

  const enough = await quoteSwap(finder, {
    sourceAssets: [XLM],
    destinationAsset: USDC,
    destinationAmount: "14000000000",
    availableBalances: { native: "30000000" },
  });
  assert.ok(enough);
  assert.equal(enough!.sourceAsset.code, "XLM");
});

test("quoteSwap skips malformed record amounts instead of throwing BigInt syntax errors", async () => {
  const finder = makeFinder([
    { sourceAmount: "not-a-number", destinationAmount: "14000000000", path: [] },
    { sourceAmount: "20.5", destinationAmount: "14000000000", path: [] },
    { sourceAmount: "20000000", destinationAmount: "14000000000", path: [] },
  ]);
  const quote = await quoteSwap(finder, {
    sourceAssets: [XLM],
    destinationAsset: USDC,
    destinationAmount: "14000000000",
  });
  assert.ok(quote);
  assert.equal(quote!.sourceAmount, "20000000");

  const onlyBad = await quoteSwap(makeFinder([{ sourceAmount: "bad", destinationAmount: "14000000000", path: [] }]), {
    sourceAssets: [XLM],
    destinationAsset: USDC,
    destinationAmount: "14000000000",
  });
  assert.equal(onlyBad, undefined);
});

test("spendableBalances keeps the native minimum reserve and open-offer selling liabilities back", () => {
  const account = {
    subentry_count: 2,
    balances: [
      { asset_type: "native", balance: "10.0000000", selling_liabilities: "1.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "EUR", asset_issuer: EUR_ISSUER, balance: "100.0000000", selling_liabilities: "60.0000000" },
    ],
  };
  // (2 + 2 subentries) * 0.5 XLM = 2 XLM reserve; minus 1 XLM in open offers.
  assert.equal(minimumNativeReserveStroops(account).toString(), "20000000");
  const spendable = spendableBalances(account);
  const native = spendable.find((entry) => entry.asset.isNative());
  const eur = spendable.find((entry) => entry.asset.code === "EUR");
  assert.equal(native?.total, "100000000");
  assert.equal(native?.available, "70000000", "10 XLM - 2 XLM reserve - 1 XLM open offer = 7 XLM");
  assert.equal(eur?.total, "1000000000");
  assert.equal(eur?.available, "400000000", "100 EUR - 60 EUR in open offers = 40 EUR");
});

test("spendableBalances returns zero available for a sponsored account with no native balance", () => {
  const account = {
    subentry_count: 0,
    num_sponsoring: 0,
    num_sponsored: 2,
    balances: [{ asset_type: "native", balance: "0.0000000" }],
  };
  assert.equal(minimumNativeReserveStroops(account).toString(), "0");
  const native = spendableBalances(account).find((entry) => entry.asset.isNative());
  assert.equal(native?.available, "0", "a sponsored account can hold zero XLM and never has negative balance");
});

test("spendableBalances skips malformed balance lines without throwing", () => {
  const spendable = spendableBalances({
    subentry_count: 0,
    balances: [
      { asset_type: "native", balance: "oops" },
      { asset_type: "native", balance: "5.0000000", selling_liabilities: "bogus" },
      { asset_type: "credit_alphanum4", asset_code: "BAD", asset_issuer: "not-an-issuer", balance: "1.0000000" },
    ] as never,
  });
  assert.equal(spendable.length, 0);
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

test("pickBestPath returns undefined for an empty list or malformed amounts", () => {
  assert.equal(pickBestPath([], "14000000000"), undefined);
  assert.equal(pickBestPath([{ sourceAmount: "bad", destinationAmount: "14000000000", path: [] }], "14000000000"), undefined);
});

test("applySlippage rounds sourceAmount up by the slippage ceiling", () => {
  assert.equal(applySlippage("20000000", 50), "20100000", "20000000 + 0.5% = 20100000");
  assert.equal(applySlippage("10000000", 10000), "20000000", "100% slippage doubles");
  assert.equal(applySlippage("1", 50), "2", "sub-stroop amounts round up to at least one");
});
