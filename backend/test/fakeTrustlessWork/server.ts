/**
 * A stateful, in-memory stand-in for the Trustless Work REST API, limited to
 * the single-release routes `@trustless-work/escrow-js` calls for Pactly.
 *
 * What it assumes about the real service is listed in `ASSUMPTIONS.md`.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TimeoutInfinite,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { EscrowErrorCode, EscrowSummary, GeneralApiErrorCode, Roles } from "@trustless-work/escrow-js";

const ESCROW_PREFIX = "/escrow/single-release/v2/";
const SCALE = 10_000_000n;
const MAX_PAGE_SIZE = 100;

const ROUTES = {
  [`POST ${ESCROW_PREFIX}deploy`]: "deploy",
  [`POST ${ESCROW_PREFIX}fund`]: "fund",
  [`POST ${ESCROW_PREFIX}change-milestone-status`]: "change-milestone-status",
  [`POST ${ESCROW_PREFIX}approve-milestones`]: "approve-milestones",
  [`POST ${ESCROW_PREFIX}release-funds`]: "release-funds",
  [`POST ${ESCROW_PREFIX}dispute`]: "dispute",
  [`POST ${ESCROW_PREFIX}resolve-dispute`]: "resolve-dispute",
  "POST /stellar/send-transaction": "send-transaction",
  "GET /escrows": "list-escrows",
} as const;

export type FakeRoute = (typeof ROUTES)[keyof typeof ROUTES];

export type FakeFailure =
  /** Answers normally, but only after `ms`. */
  | { kind: "latency"; ms: number }
  /** A bare HTTP error with no Problem Details. With `afterApplying`, the
   * request takes effect first and only its answer is lost. */
  | { kind: "status"; status: number; afterApplying?: boolean }
  /** HTTP 200 with a body that is not JSON. */
  | { kind: "malformed" }
  /** The refusal a bad API key gets. */
  | { kind: "auth" };

export interface FakeTrustlessWorkOptions {
  networkPassphrase: string;
  apiKey: string;
  /** `0`, the default, picks a free port. */
  port?: number;
}

export interface FakeTrustlessWork {
  url: string;
  /** Fails the next `times` calls to `route` (default 1). */
  failNext(route: FakeRoute, failure: FakeFailure, times?: number): void;
  /** Every call that reached a route, in order. */
  calls: FakeRoute[];
  close(): Promise<void>;
}

interface Milestone {
  description: string;
  status: string;
  approvalsTarget: number;
  approvedBy: string[];
}

interface EscrowRecord {
  ordinal: number;
  contractId: string;
  engagementId: string;
  title: string;
  description: string;
  amount: bigint;
  platformFee: number;
  roles: Roles;
  milestones: Milestone[];
  trustline: { contractId: string; symbol: string };
  balance: bigint;
  dispute: { isDisputed: boolean; reason: string; resolved: boolean };
  released: boolean;
  lastLedgerSeq: number;
  createdAt: string;
  updatedAt: string;
}

interface PendingTransaction {
  signer: string;
  /** Throws a {@link Refusal} when the action is not allowed right now. */
  check: () => void;
  apply: (ledger: number) => EscrowRecord;
  result?: { txHash: string; ledger: number; contractId: string; escrow: EscrowSummary };
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: EscrowErrorCode | GeneralApiErrorCode | "AUTH_INVALID_CREDENTIAL",
    detail: string,
  ) {
    super(detail);
  }
}

const invalid = (detail: string): Refusal => new Refusal(400, "VALIDATION_ERROR", detail);

function field(body: Record<string, unknown>, name: string): unknown {
  if (body[name] === undefined || body[name] === null) throw invalid(`${name} is required`);
  return body[name];
}

function text(body: Record<string, unknown>, name: string): string {
  const value = field(body, name);
  if (typeof value !== "string" || value.trim() === "") throw invalid(`${name} must be a non-empty string`);
  return value;
}

function objects(body: Record<string, unknown>, name: string): Record<string, unknown>[] {
  const value = field(body, name);
  if (!Array.isArray(value) || value.some((item) => typeof item !== "object" || item === null)) {
    throw invalid(`${name} must be a list of objects`);
  }
  return value as Record<string, unknown>[];
}

function account(body: Record<string, unknown>, name: string): string {
  const value = text(body, name);
  if (!StrKey.isValidEd25519PublicKey(value)) throw invalid(`${name} must be a Stellar account`);
  return value;
}

/** A decimal *number*, as the SDK sends it, to 7-decimal units. An integer
 * string is refused: accepting one would hide a caller that skipped the
 * conversion. */
function units(body: Record<string, unknown>, name: string): bigint {
  const value = field(body, name);
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`${name} must be a decimal number`);
  if (value <= 0) throw new Refusal(400, "ESCROW_AMOUNT_CANNOT_BE_ZERO", `${name} must be positive`);
  const fixed = value.toFixed(7);
  if (Number(fixed) !== value) throw invalid(`${name} has more than 7 decimals`);
  return BigInt(fixed.replace(".", ""));
}

function decimal(value: bigint): string {
  const fraction = (value % SCALE).toString().padStart(7, "0").replace(/0+$/, "");
  return `${value / SCALE}${fraction && `.${fraction}`}`;
}

function parseRoles(body: Record<string, unknown>): Roles {
  const raw = field(body, "roles") as Record<string, unknown>;
  const many = (name: string): string[] => {
    const value = field(raw, name);
    if (!Array.isArray(value) || value.length === 0 || !value.every((item) => StrKey.isValidEd25519PublicKey(item))) {
      throw invalid(`roles.${name} must be a non-empty list of Stellar accounts`);
    }
    return value as string[];
  };
  return {
    approvers: many("approvers"),
    serviceProviders: many("serviceProviders"),
    releaseSigners: many("releaseSigners"),
    disputeResolvers: many("disputeResolvers"),
    receiver: account(raw, "receiver"),
    platform: account(raw, "platform"),
    admin: account(raw, "admin"),
  };
}

function toSummary(escrow: EscrowRecord): EscrowSummary {
  return {
    network: "testnet",
    contractId: escrow.contractId,
    type: "single-release",
    engagementId: escrow.engagementId,
    status: escrow.dispute.isDisputed ? "disputed" : escrow.released || escrow.dispute.resolved ? "released" : "active",
    totalAmount: null,
    balance: decimal(escrow.balance),
    asset: { name: escrow.trustline.symbol, address: null, contractId: escrow.trustline.contractId },
    lastLedgerSeq: String(escrow.lastLedgerSeq),
    createdAt: escrow.createdAt,
    updatedAt: escrow.updatedAt,
    snapshot: {
      title: escrow.title,
      description: escrow.description,
      engagementId: escrow.engagementId,
      trustline: { address: "", ...escrow.trustline },
      platformFee: String(escrow.platformFee),
      roles: escrow.roles,
      amount: decimal(escrow.amount),
      milestones: escrow.milestones.map(({ approvedBy, ...milestone }) => ({
        ...milestone,
        approvals: { target: milestone.approvalsTarget, approvalCount: approvedBy.length, approvedBy: [...approvedBy] },
      })),
      dispute: { ...escrow.dispute },
      released: escrow.released,
    },
  };
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Refused below, the same way as any other non-object body.
  }
  throw invalid("The body must be a JSON object");
}

export async function startFakeTrustlessWork(options: FakeTrustlessWorkOptions): Promise<FakeTrustlessWork> {
  if (options.networkPassphrase !== Networks.TESTNET) {
    throw new Error(
      `The fake Trustless Work server only runs with the test network passphrase, got "${options.networkPassphrase}".`,
    );
  }

  const escrows = new Map<string, EscrowRecord>();
  const transactions = new Map<string, PendingTransaction>();
  const failures: { route: FakeRoute; failure: FakeFailure }[] = [];
  const calls: FakeRoute[] = [];
  let ledger = 1000;
  let sequence = 0;

  function build(action: string, contractId: string, transaction: PendingTransaction): { unsignedXdr: string; txHash: string } {
    transaction.check();
    // A fresh sequence number per build keeps every hash unique.
    const envelope = new TransactionBuilder(new Account(transaction.signer, String(sequence++)), {
      fee: "100",
      networkPassphrase: options.networkPassphrase,
    })
      .addOperation(Operation.manageData({ name: `fake-trustless-work:${action}`, value: contractId }))
      .setTimeout(TimeoutInfinite)
      .build();
    const txHash = Buffer.from(envelope.hash()).toString("hex");
    transactions.set(txHash, transaction);
    return { unsignedXdr: envelope.toXDR(), txHash };
  }

  function existing(contractId: string): EscrowRecord {
    const escrow = escrows.get(contractId);
    if (!escrow) throw new Refusal(404, "ESCROW_NOT_FOUND", `No escrow ${contractId}`);
    return escrow;
  }

  /** Builds an action on an escrow that already exists. `rule` runs now and
   * again when the transaction is submitted. */
  function act(
    action: string,
    contractId: string,
    signer: string,
    rule: (escrow: EscrowRecord) => void,
    change: (escrow: EscrowRecord) => void,
  ): { unsignedXdr: string; txHash: string } {
    return build(action, contractId, {
      signer,
      check: () => {
        const escrow = existing(contractId);
        if (escrow.released) throw new Refusal(409, "ESCROW_ALREADY_RELEASED", "The escrow is already released");
        if (escrow.dispute.resolved) throw new Refusal(409, "ESCROW_ALREADY_RESOLVED", "The dispute is already resolved");
        rule(escrow);
      },
      apply: (atLedger) => {
        const escrow = existing(contractId);
        change(escrow);
        escrow.lastLedgerSeq = atLedger;
        escrow.updatedAt = new Date().toISOString();
        return escrow;
      },
    });
  }

  const requireRole = (members: string[], signer: string, code: EscrowErrorCode): void => {
    if (!members.includes(signer)) throw new Refusal(403, code, `${signer} does not hold the role this action needs`);
  };
  const requireFunded = (escrow: EscrowRecord): void => {
    if (escrow.balance < escrow.amount) throw new Refusal(409, "ESCROW_NOT_FUNDED", "The escrow is not fully funded");
  };
  const requireNoDispute = (escrow: EscrowRecord): void => {
    if (escrow.dispute.isDisputed) {
      throw new Refusal(409, "ESCROW_OPENED_FOR_DISPUTE_RESOLUTION", "The escrow has an open dispute");
    }
  };
  const milestoneAt = (escrow: EscrowRecord, index: unknown): Milestone => {
    const milestone = typeof index === "number" ? escrow.milestones[index] : undefined;
    if (!milestone) throw new Refusal(400, "ESCROW_INVALID_MILESTONE_INDEX", `No milestone ${String(index)}`);
    return milestone;
  };

  type Handler = (body: Record<string, unknown>, query: URLSearchParams) => unknown;
  const handlers: Record<FakeRoute, Handler> = {
    deploy(body) {
      const signer = account(body, "signer");
      const roles = parseRoles(body);
      const trustline = field(body, "trustline") as Record<string, unknown>;
      const milestones = objects(body, "milestones").map((milestone): Milestone => {
        const approvalsTarget = milestone.approvalsTarget;
        if (typeof approvalsTarget !== "number" || approvalsTarget < 1) {
          throw new Refusal(400, "ESCROW_TARGET_CANNOT_BE_ZERO", "approvalsTarget must be at least 1");
        }
        if (approvalsTarget > roles.approvers.length) {
          throw new Refusal(400, "ESCROW_TARGET_EXCEEDS_APPROVERS", "approvalsTarget is above the number of approvers");
        }
        return { description: text(milestone, "description"), status: "pending", approvalsTarget, approvedBy: [] };
      });
      if (milestones.length === 0) throw new Refusal(400, "ESCROW_NO_MILESTONE_DEFINED", "At least one milestone is needed");
      const draft = {
        contractId: StrKey.encodeContract(randomBytes(32)),
        engagementId: text(body, "engagementId"),
        title: text(body, "title"),
        description: text(body, "description"),
        amount: units(body, "amount"),
        platformFee: Number(field(body, "platformFee")),
        roles,
        milestones,
        trustline: { contractId: text(trustline, "contractId"), symbol: text(trustline, "symbol") },
      };
      const built = build("deploy", draft.contractId, {
        signer,
        check: () => {},
        apply: (atLedger) => {
          const now = new Date().toISOString();
          const escrow: EscrowRecord = {
            ...draft,
            ordinal: escrows.size + 1,
            balance: 0n,
            dispute: { isDisputed: false, reason: "", resolved: false },
            released: false,
            lastLedgerSeq: atLedger,
            createdAt: now,
            updatedAt: now,
          };
          escrows.set(escrow.contractId, escrow);
          return escrow;
        },
      });
      return { ...built, contractId: draft.contractId };
    },

    fund(body) {
      const amount = units(body, "amount");
      return act("fund", text(body, "contractId"), account(body, "signer"), requireNoDispute, (escrow) => {
        escrow.balance += amount;
      });
    },

    "change-milestone-status"(body) {
      const signer = account(body, "serviceProvider");
      const updates = objects(body, "updates").map((update) => ({ index: update.index, status: text(update, "newStatus") }));
      if (updates.length === 0) throw new Refusal(400, "ESCROW_BATCH_MILESTONE_UPDATE_EMPTY", "No milestone to update");
      return act(
        "change-milestone-status",
        text(body, "contractId"),
        signer,
        (escrow) => {
          requireRole(escrow.roles.serviceProviders, signer, "ESCROW_ONLY_SERVICE_PROVIDER_CAN_CHANGE_MILESTONE_STATUS");
          requireNoDispute(escrow);
          requireFunded(escrow);
          for (const update of updates) {
            const milestone = milestoneAt(escrow, update.index);
            if (milestone.approvedBy.length >= milestone.approvalsTarget) {
              throw new Refusal(409, "ESCROW_MILESTONE_HAS_ALREADY_BEEN_APPROVED", "The milestone is already approved");
            }
          }
        },
        (escrow) => {
          for (const update of updates) milestoneAt(escrow, update.index).status = update.status;
        },
      );
    },

    "approve-milestones"(body) {
      const signer = account(body, "approver");
      const indexes = field(body, "milestoneIndexes");
      if (!Array.isArray(indexes) || indexes.length === 0) {
        throw new Refusal(400, "ESCROW_BATCH_MILESTONE_APPROVE_EMPTY", "No milestone to approve");
      }
      return act(
        "approve-milestones",
        text(body, "contractId"),
        signer,
        (escrow) => {
          requireRole(escrow.roles.approvers, signer, "ESCROW_UNAUTHORIZED_APPROVER");
          requireNoDispute(escrow);
          requireFunded(escrow);
          for (const index of indexes) {
            if (milestoneAt(escrow, index).approvedBy.includes(signer)) {
              throw new Refusal(409, "ESCROW_APPROVER_ALREADY_APPROVED_MILESTONE", "This approver already approved it");
            }
          }
        },
        (escrow) => {
          for (const index of indexes) milestoneAt(escrow, index).approvedBy.push(signer);
        },
      );
    },

    "release-funds"(body) {
      const signer = account(body, "releaseSigner");
      return act(
        "release-funds",
        text(body, "contractId"),
        signer,
        (escrow) => {
          requireRole(escrow.roles.releaseSigners, signer, "ESCROW_ONLY_RELEASE_SIGNER_CAN_RELEASE");
          requireNoDispute(escrow);
          requireFunded(escrow);
          if (escrow.milestones.some((milestone) => milestone.approvedBy.length < milestone.approvalsTarget)) {
            throw new Refusal(409, "ESCROW_NOT_COMPLETED", "Every milestone must be approved before a release");
          }
        },
        (escrow) => {
          escrow.released = true;
          escrow.balance = 0n;
        },
      );
    },

    dispute(body) {
      const signer = account(body, "signer");
      const reason = text(body, "reason");
      return act(
        "dispute",
        text(body, "contractId"),
        signer,
        (escrow) => {
          const { approvers, serviceProviders, releaseSigners, disputeResolvers, receiver, platform, admin } = escrow.roles;
          if (disputeResolvers.includes(signer)) {
            throw new Refusal(403, "ESCROW_DISPUTE_RESOLVER_CANNOT_DISPUTE", "The dispute resolver cannot open a dispute");
          }
          requireRole(
            [...approvers, ...serviceProviders, ...releaseSigners, receiver, platform, admin],
            signer,
            "ESCROW_UNAUTHORIZED_TO_CHANGE_DISPUTE_FLAG",
          );
          if (escrow.dispute.isDisputed) throw new Refusal(409, "ESCROW_ALREADY_IN_DISPUTE", "A dispute is already open");
          requireFunded(escrow);
        },
        (escrow) => {
          escrow.dispute = { isDisputed: true, reason, resolved: false };
        },
      );
    },

    "resolve-dispute"(body) {
      const signer = account(body, "disputeResolver");
      const total = objects(body, "distributions").reduce((sum, share) => {
        account(share, "address");
        return sum + units(share, "amount");
      }, 0n);
      return act(
        "resolve-dispute",
        text(body, "contractId"),
        signer,
        (escrow) => {
          requireRole(escrow.roles.disputeResolvers, signer, "ESCROW_ONLY_DISPUTE_RESOLVER_CAN_EXECUTE");
          if (!escrow.dispute.isDisputed) throw new Refusal(409, "ESCROW_NOT_IN_DISPUTE", "No dispute is open");
          if (total !== escrow.balance) {
            throw new Refusal(
              400,
              "ESCROW_DISTRIBUTIONS_MUST_EQUAL_BALANCE",
              `Distributions add up to ${decimal(total)}, the balance is ${decimal(escrow.balance)}`,
            );
          }
        },
        (escrow) => {
          escrow.dispute = { ...escrow.dispute, isDisputed: false, resolved: true };
          escrow.balance = 0n;
        },
      );
    },

    "send-transaction"(body) {
      let envelope;
      try {
        envelope = TransactionBuilder.fromXDR(text(body, "signedXdr"), options.networkPassphrase);
      } catch {
        throw invalid("signedXdr does not decode");
      }
      if (!(envelope instanceof Transaction)) throw invalid("signedXdr must not be a fee-bump envelope");
      const hash = Buffer.from(envelope.hash());
      const txHash = hash.toString("hex");
      const pending = transactions.get(txHash);
      if (!pending) throw new Refusal(400, "BAD_REQUEST", "This transaction was not built here");
      const signer = Keypair.fromPublicKey(pending.signer);
      if (!envelope.signatures.some((entry) => signer.verify(hash, entry.signature.value))) {
        throw new Refusal(400, "BAD_REQUEST", `The transaction is not signed by ${pending.signer}`);
      }
      if (!pending.result) {
        // No `await` between the check and the change, so two competing
        // submissions can never both pass.
        pending.check();
        ledger += 1;
        const escrow = pending.apply(ledger);
        pending.result = { txHash, ledger, contractId: escrow.contractId, escrow: toSummary(escrow) };
      }
      return { ...pending.result, code: "STELLAR_TX_SUBMITTED" };
    },

    "list-escrows"(_body, query) {
      const limit = Number(query.get("limit") ?? "20");
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
        throw invalid(`limit must be between 1 and ${MAX_PAGE_SIZE}`);
      }
      const cursor = query.get("cursor");
      const after = cursor === null ? 0 : Number(Buffer.from(cursor, "base64url").toString("utf8"));
      if (!Number.isInteger(after)) throw invalid("cursor is not one this server issued");
      // Ignoring a filter would return rows the caller asked to leave out.
      for (const name of query.keys()) {
        if (!["contractIds", "limit", "cursor"].includes(name)) throw invalid(`The fake does not support "${name}"`);
      }
      const wanted = query.getAll("contractIds").flatMap((value) => value.split(","));
      const matching = [...escrows.values()].filter(
        (escrow) => escrow.ordinal > after && (wanted.length === 0 || wanted.includes(escrow.contractId)),
      );
      const page = matching.slice(0, limit);
      const last = page.at(-1);
      const hasMore = matching.length > page.length;
      return {
        data: page.map(toSummary),
        hasMore,
        nextCursor: hasMore && last ? Buffer.from(String(last.ordinal)).toString("base64url") : null,
      };
    },
  };

  function reply(response: ServerResponse, status: number, body: string, contentType: string): void {
    response.writeHead(status, { "content-type": contentType }).end(body);
  }

  function refuse(response: ServerResponse, path: string, refusal: Refusal): void {
    const problem = {
      type: `https://fake.trustlesswork.invalid/problems/${refusal.code.toLowerCase()}`,
      title: refusal.code,
      status: refusal.status,
      code: refusal.code,
      detail: refusal.message,
      instance: path,
    };
    reply(response, refusal.status, JSON.stringify(problem), "application/problem+json");
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://fake.invalid");
    const route = (ROUTES as Record<string, FakeRoute>)[`${request.method} ${url.pathname}`];
    if (!route) {
      reply(response, 404, "Not Found", "text/plain");
      return;
    }
    calls.push(route);
    const planned = failures.findIndex((entry) => entry.route === route);
    const failure = planned === -1 ? undefined : failures.splice(planned, 1)[0]?.failure;
    try {
      const body = request.method === "POST" ? await readJson(request) : {};
      if (failure?.kind === "latency") await new Promise((resolve) => setTimeout(resolve, failure.ms));
      if (failure?.kind === "malformed") {
        reply(response, 200, "<html>not json", "application/json");
        return;
      }
      if (failure?.kind === "status" && !failure.afterApplying) {
        reply(response, failure.status, "upstream error", "text/plain");
        return;
      }
      if (failure?.kind === "auth" || request.headers["x-api-key"] !== options.apiKey) {
        throw new Refusal(401, "AUTH_INVALID_CREDENTIAL", "The API key is not valid");
      }
      const result = handlers[route](body, url.searchParams);
      if (failure?.kind === "status") {
        reply(response, failure.status, "upstream error", "text/plain");
        return;
      }
      reply(response, 200, JSON.stringify(result), "application/json");
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      refuse(response, url.pathname, error);
    }
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      console.error("[fake-trustless-work]", error);
      if (!response.headersSent) reply(response, 500, "the fake itself failed", "text/plain");
    });
  });
  // Loopback only: anyone who can reach it can move every fake escrow.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    failNext: (route, failure, times = 1) => {
      for (let count = 0; count < times; count += 1) failures.push({ route, failure });
    },
    calls,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
