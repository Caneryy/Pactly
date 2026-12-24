/**
 * Live RPC seams for the TTL keeper. Tests inject `readEntries`,
 * `restoreEntry`, `extendBooking` and `extendInstance` and never import
 * this module.
 */
import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";

import { config } from "../config.js";
import type { LedgerEntryObservation, ReadLedgerEntries } from "./ttl-keeper.js";

function bookingKey(contractId: string, bookingId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Booking"),
        nativeToScVal(Uint8Array.from(Buffer.from(bookingId, "hex")), { type: "bytes" }),
      ]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

function instanceKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

function observe(
  entries: rpc.Api.LedgerEntryResult[],
  key: xdr.LedgerKey,
  latestLedger: number,
): LedgerEntryObservation {
  const encoded = key.toXDR("base64");
  const found = entries.find((entry) => entry.key.toXDR("base64") === encoded);
  if (!found || found.liveUntilLedgerSeq === undefined) return { archived: true };
  return {
    liveUntilLedger: found.liveUntilLedgerSeq,
    archived: found.liveUntilLedgerSeq <= latestLedger,
  };
}

export function liveReadEntries(contractId: string): ReadLedgerEntries {
  const server = new rpc.Server(config.sorobanRpcUrl);
  return async (bookingIds) => {
    const keys = [instanceKey(contractId), ...bookingIds.map((id) => bookingKey(contractId, id))];
    const response = await server.getLedgerEntries(...keys);
    const bookings = new Map<string, LedgerEntryObservation>();
    for (const bookingId of bookingIds) {
      bookings.set(bookingId, observe(response.entries, bookingKey(contractId, bookingId), response.latestLedger));
    }
    return {
      latestLedger: response.latestLedger,
      instance: observe(response.entries, instanceKey(contractId), response.latestLedger),
      bookings,
    };
  };
}

async function submitOpsTransaction(
  build: (account: Awaited<ReturnType<rpc.Server["getAccount"]>>) => ReturnType<TransactionBuilder["build"]>,
): Promise<string> {
  const ops = Keypair.fromSecret(config.escrowOpsSecret);
  const server = new rpc.Server(config.sorobanRpcUrl);
  const account = await server.getAccount(ops.publicKey());
  const tx = build(account);
  const simulation = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simulation)) {
    throw new Error(simulation.error);
  }
  const prepared = rpc.assembleTransaction(tx, simulation).build();
  prepared.sign(ops);
  const sent = await server.sendTransaction(prepared);
  if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
    throw new Error(`TTL transaction was rejected before submission (status ${sent.status}).`);
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const result = await server.getTransaction(sent.hash);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`TTL transaction ${sent.hash} failed.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error(`Timed out waiting for TTL transaction ${sent.hash}.`);
}

export function liveRestoreEntry(contractId: string): (bookingId: string | "instance") => Promise<void> {
  return async (bookingId) => {
    const key = bookingId === "instance" ? instanceKey(contractId) : bookingKey(contractId, bookingId);
    await submitOpsTransaction((account) =>
      new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: config.stellarNetworkPassphrase,
      })
        .setSorobanData(new SorobanDataBuilder().setReadWrite([key]).build())
        .addOperation(Operation.restoreFootprint())
        .setTimeout(30)
        .build(),
    );
  };
}

export function liveExtendBooking(contractId: string): (bookingId: string) => Promise<string> {
  return async (bookingId) => {
    const contract = new Contract(contractId);
    return submitOpsTransaction((account) =>
      new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: config.stellarNetworkPassphrase,
      })
        .addOperation(
          contract.call(
            "extend_booking_ttl",
            nativeToScVal(Uint8Array.from(Buffer.from(bookingId, "hex")), { type: "bytes" }),
          ),
        )
        .setTimeout(30)
        .build(),
    );
  };
}

export function liveExtendInstance(contractId: string): () => Promise<string> {
  const contract = new Contract(contractId);
  return async () =>
    submitOpsTransaction((account) =>
      new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: config.stellarNetworkPassphrase,
      })
        .addOperation(contract.call("extend_instance_ttl"))
        .setTimeout(30)
        .build(),
    );
}
