import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { EscrowSummary, ListEscrowsResponse } from "@trustless-work/escrow-js";

import { createApp } from "../src/app.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { updateEscrowContractId } from "../src/db/bookings.js";
import { runReconcilerOnce } from "../src/escrow/trustless-work/reconciler.js";
import { closeDatabase, openTestDatabase, seedBooking, seedProviderProfile } from "./helpers.js";

function fakeContractId(): string {
  return StrKey.encodeContract(randomBytes(32));
}

function escrowRow(params: {
  contractId: string;
  bookingId: string;
  client: string;
  provider: string;
  platform: string;
  token: string;
}): EscrowSummary {
  return {
    network: "testnet",
    contractId: params.contractId,
    type: "single-release",
    engagementId: params.bookingId,
    status: "active",
    totalAmount: null,
    balance: "1",
    asset: { name: "USDC", address: params.token, contractId: params.token },
    lastLedgerSeq: "100",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    snapshot: {
      title: "Pactly booking",
      description: "Pactly session deposit",
      engagementId: params.bookingId,
      trustline: { address: params.token, contractId: params.token, symbol: "USDC" },
      platformFee: "0",
      roles: {
        approvers: [params.client],
        serviceProviders: [params.provider],
        releaseSigners: [params.provider],
        receiver: params.provider,
        platform: params.platform,
        disputeResolvers: [params.platform],
        admin: params.platform,
      },
      amount: "1",
      milestones: [{ description: "session", approvalsTarget: 1 }],
    },
  };
}

async function readStreamUntil(
  response: Response,
  predicate: (text: string) => boolean,
  timeoutMs = 2000,
): Promise<{ reader: ReadableStreamDefaultReader<Uint8Array>; text: string }> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (!predicate(text)) {
    if (Date.now() > deadline) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`timed out waiting for stream text; got: ${text}`);
    }
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timeout; got: ${text}`)), Math.max(1, deadline - Date.now()))),
    ]);
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  return { reader, text };
}

function parseDataEvents(text: string): Array<{ id?: string; data: Record<string, unknown> }> {
  const events: Array<{ id?: string; data: Record<string, unknown> }> = [];
  for (const block of text.split("\n\n")) {
    let id: string | undefined;
    let data: string | undefined;
    for (const line of block.split("\n")) {
      if (line.startsWith("id:")) id = line.slice(3).trim();
      if (line.startsWith("data:")) data = line.slice(5).trim();
    }
    if (data && id) {
      try {
        events.push({ id, data: JSON.parse(data) as Record<string, unknown> });
      } catch {
        // ignore heartbeat or non-JSON
      }
    }
  }
  return events;
}

test("authenticated client receives a transition event, stranger receives nothing, reconnect replays in order", async () => {
  const result = openTestDatabase();
  try {
    const platform = Keypair.random().publicKey();
    const client = Keypair.random().publicKey();
    const provider = Keypair.random().publicKey();
    const stranger = Keypair.random().publicKey();
    const token = fakeContractId();
    const providerProfileId = await seedProviderProfile(result, { walletAddress: provider });
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: client,
      tokenAddress: token,
      depositAmount: "10000000",
    });
    const contractId = fakeContractId();
    await updateEscrowContractId(result.db, bookingId, contractId);

    const row = escrowRow({ contractId, bookingId, client, provider, platform, token });
    const listEscrows = async (): Promise<ListEscrowsResponse> => ({ data: [row], hasMore: false, nextCursor: null });

    const app = createApp(result.db, {
      streamHeartbeatIntervalMs: 50,
      streamPollIntervalMs: 10,
    });
    const clientToken = await issuePactlyJwt(client);
    const strangerToken = await issuePactlyJwt(stranger);

    const clientStream = await app.request(`/me/stream?token=${encodeURIComponent(clientToken)}`);
    assert.equal(clientStream.status, 200);
    const strangerStream = await app.request(`/me/stream?token=${encodeURIComponent(strangerToken)}`);
    assert.equal(strangerStream.status, 200);

    await runReconcilerOnce({
      db: result.db,
      listEscrows,
      platformAddress: platform,
    });

    const { reader, text } = await readStreamUntil(clientStream, (value) => value.includes("escrow_transition"));
    const events = parseDataEvents(text);
    const transition = events.find((event) => event.data.type === "escrow_transition");
    assert.ok(transition, "client must receive the transition event");
    assert.equal(transition.data.bookingId, bookingId);
    assert.equal(transition.data.escrowState, "locked");
    assert.equal(transition.data.amount, undefined, "events carry no amounts");
    const firstId = transition.id!;
    await reader.cancel().catch(() => undefined);

    // Stranger receives nothing for this booking.
    await new Promise((resolve) => setTimeout(resolve, 80));
    const strangerReader = strangerStream.body!.getReader();
    const strangerRead = await Promise.race([
      strangerReader.read().then((chunk) => (chunk.done ? "" : new TextDecoder().decode(chunk.value))),
      new Promise<string>((resolve) => setTimeout(() => resolve(""), 120)),
    ]);
    await strangerReader.cancel().catch(() => undefined);
    assert.ok(!strangerRead.includes("escrow_transition"), "stranger must not receive the booking event");

    // Publish a second transition (balance change) then reconnect with the
    // first event's id and replay only what was missed, in order.
    const { publishStreamEventSync } = await import("../src/http/stream.js");
    publishStreamEventSync(result.db, bookingId, "balance_state", { balanceState: "paid_cash" });

    const replay = await app.request(`/me/stream?token=${encodeURIComponent(clientToken)}`, {
      headers: { "Last-Event-ID": firstId },
    });
    const replayResult = await readStreamUntil(replay, (value) => value.includes("paid_cash"));
    const replayEvents = parseDataEvents(replayResult.text);
    assert.ok(replayEvents.every((event) => Number(event.id) > Number(firstId)));
    assert.equal(replayEvents[0]?.data.type, "balance_state");
    assert.equal(replayEvents[0]?.data.balanceState, "paid_cash");
    await replayResult.reader.cancel().catch(() => undefined);
  } finally {
    closeDatabase(result);
  }
});

test("heartbeat is sent while idle and serverless streaming returns 503", async () => {
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const app = createApp(result.db, { streamHeartbeatIntervalMs: 20, streamPollIntervalMs: 10 });
    const token = await issuePactlyJwt(client);
    const response = await app.request(`/me/stream?token=${encodeURIComponent(token)}`);
    assert.equal(response.status, 200);
    const { reader } = await readStreamUntil(response, (value) => value.includes("heartbeat"), 1500);
    await reader.cancel().catch(() => undefined);

    const serverless = createApp(result.db, { streaming: false });
    const unavailable = await serverless.request(`/me/stream?token=${encodeURIComponent(token)}`);
    assert.equal(unavailable.status, 503);
    const body = (await unavailable.json()) as { code: string };
    assert.equal(body.code, "STREAM_UNAVAILABLE");
  } finally {
    closeDatabase(result);
  }
});
