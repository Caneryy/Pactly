/**
 * Live batch read for the native reconciler. Tests inject `readBookings`
 * and never import this module.
 */
import {
  Account,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

import { config } from "../config.js";
import type { NativeBookingRead, OnChainNativeBooking, ReadNativeBookings } from "./reconciler.js";

const BOOKING_STATES = ["Locked", "Released", "Refunded", "Disputed"] as const;

/** `BookingState` is a `u32` enum on chain (`Locked = 0` .. `Disputed = 3`).
 * Anything else is refused rather than read as a settled booking. */
function bookingStateFromNative(value: unknown): OnChainNativeBooking["state"] {
  const raw = Array.isArray(value) && value.length === 1 ? value[0] : value;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw < BOOKING_STATES.length) {
    return BOOKING_STATES[raw]!;
  }
  if (typeof raw === "string" && (BOOKING_STATES as readonly string[]).includes(raw)) {
    return raw as OnChainNativeBooking["state"];
  }
  throw new Error(`unknown on-chain booking state ${JSON.stringify(raw)}`);
}

function decodeBooking(native: {
  client: string;
  professional: string;
  token: string;
  amount: bigint;
  cancel_deadline: bigint;
  state: unknown;
}): OnChainNativeBooking {
  const state = bookingStateFromNative(native.state);
  return {
    client: String(native.client),
    professional: String(native.professional),
    token: String(native.token),
    amount: native.amount.toString(),
    cancelDeadline: Number(native.cancel_deadline),
    state,
  };
}

export function liveReadNativeBookings(contractId: string): ReadNativeBookings {
  const server = new rpc.Server(config.sorobanRpcUrl);
  return async (bookingIds) => {
    const reads = new Map<string, NativeBookingRead>();
    if (bookingIds.length === 0) return reads;

    const source = Keypair.random();
    const account = new Account(source.publicKey(), "0");
    const contract = new Contract(contractId);
    const ids = bookingIds.map((bookingId) =>
      nativeToScVal(Uint8Array.from(Buffer.from(bookingId, "hex")), { type: "bytes" }),
    );
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: config.stellarNetworkPassphrase,
    })
      .addOperation(contract.call("get_bookings", xdr.ScVal.scvVec(ids)))
      .setTimeout(30)
      .build();

    const simulation = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(simulation)) {
      const archived = /archiv/i.test(simulation.error);
      for (const bookingId of bookingIds) {
        reads.set(bookingId, {
          status: archived ? "archived" : "failed",
          reason: simulation.error,
        });
      }
      return reads;
    }

    const retval = simulation.result?.retval;
    if (!retval) {
      for (const bookingId of bookingIds) {
        reads.set(bookingId, { status: "failed", reason: "get_bookings returned no value" });
      }
      return reads;
    }

    const decoded = scValToNative(retval) as Array<Parameters<typeof decodeBooking>[0] | null>;
    bookingIds.forEach((bookingId, index) => {
      const row = decoded[index];
      if (!row) {
        reads.set(bookingId, { status: "missing" });
        return;
      }
      try {
        reads.set(bookingId, { status: "found", booking: decodeBooking(row) });
      } catch (error) {
        reads.set(bookingId, { status: "failed", reason: (error as Error).message });
      }
    });
    return reads;
  };
}
