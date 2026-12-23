/** Puts the escrow contract, a test token and three funded parties on a fresh
 * local network. */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Address, Asset, BASE_FEE, Contract, Keypair, Networks, Operation, rpc, scValToNative, TransactionBuilder } from "@stellar/stellar-sdk";

import { createRpcServer } from "../src/chain/rpcServer.js";
import { fundAccount, type LocalNetwork } from "./network.js";

/** What the tests need to know. The keys exist only on this network. */
export interface Fixture {
  rpcUrl: string;
  contractId: string;
  tokenId: string;
  tokenIssuer: string;
  /** The event worker starts reading here. */
  startLedger: number;
  secrets: { client: string; provider: string; admin: string };
}

export const NETWORK_PASSPHRASE = Networks.STANDALONE;
const CLIENT_FUNDS = "1000";

type AnyOperation = Parameters<TransactionBuilder["addOperation"]>[0];

async function submit(server: rpc.Server, signer: Keypair, operation: AnyOperation, soroban: boolean): Promise<unknown> {
  const built = new TransactionBuilder(await server.getAccount(signer.publicKey()), { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const transaction = soroban ? await server.prepareTransaction(built) : built;
  transaction.sign(signer);
  let sent = await server.sendTransaction(transaction);
  for (let attempt = 0; sent.status === "TRY_AGAIN_LATER" && attempt < 10; attempt += 1) {
    await delay(1_000);
    sent = await server.sendTransaction(transaction);
  }
  if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") throw new Error(`The network refused a setup transaction: ${JSON.stringify(sent)}`);
  const result = await server.pollTransaction(sent.hash, { attempts: 60, sleepStrategy: () => 1_000 });
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`Setup transaction ${sent.hash} ended as ${result.status}`);
  return result.returnValue ? scValToNative(result.returnValue) : undefined;
}

export async function deployFixture(network: LocalNetwork, wasmPath: string): Promise<Fixture> {
  const server = createRpcServer(network.rpcUrl);
  const [client, provider, admin, issuer] = [Keypair.random(), Keypair.random(), Keypair.random(), Keypair.random()];
  for (const party of [client, provider, admin, issuer]) await fundAccount(network, party.publicKey());

  const asset = new Asset("USDC", issuer.publicKey());
  await submit(server, client, Operation.changeTrust({ asset }), false);
  await submit(server, provider, Operation.changeTrust({ asset }), false);
  await submit(server, issuer, Operation.payment({ destination: client.publicKey(), asset, amount: CLIENT_FUNDS }), false);
  await submit(server, issuer, Operation.createStellarAssetContract({ asset }), true);

  const wasmHash = (await submit(server, admin, Operation.uploadContractWasm({ wasm: readFileSync(wasmPath) }), true)) as Uint8Array;
  const contractId = (await submit(
    server,
    admin,
    Operation.createCustomContract({ address: new Address(admin.publicKey()), wasmHash, salt: randomBytes(32) }),
    true,
  )) as string;
  await submit(server, admin, new Contract(contractId).call("initialize", new Address(admin.publicKey()).toScVal()), true);

  return {
    rpcUrl: network.rpcUrl,
    contractId,
    tokenId: asset.contractId(NETWORK_PASSPHRASE),
    tokenIssuer: issuer.publicKey(),
    // Not `getLatestLedger`: it decodes the whole ledger header, which fails as
    // soon as the network runs a newer protocol than this SDK knows.
    startLedger: (await server.getHealth()).latestLedger,
    secrets: { client: client.secret(), provider: provider.secret(), admin: admin.secret() },
  };
}
