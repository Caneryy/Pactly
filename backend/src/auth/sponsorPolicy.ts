import { createHash } from "node:crypto";
import { Address, FeeBumpTransaction, StrKey, Transaction, TransactionBuilder, type Operation } from "@stellar/stellar-sdk";
import { config } from "../config.js";
import { passkeyKitRailKeypair } from "../custodial/keys.js";

export class SponsorPolicyError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: 400 | 403 | 409 | 503 = 403) {
    super(message);
    this.name = "SponsorPolicyError";
  }
}

export interface SponsoredCall {
  operation: Operation.InvokeHostFunction;
  classification: "wallet_deploy" | "app_contract_call";
  caller: string;
  id: string;
}

function refuse(code: string, message: string): never {
  throw new SponsorPolicyError(code, message);
}

export function classifySponsoredCall(xdr: string, wallet: string | undefined, ip: string): SponsoredCall {
  let transaction: Transaction | FeeBumpTransaction;
  try {
    if (xdr.length > 64_000) throw new Error("Envelope is too large");
    transaction = TransactionBuilder.fromXDR(xdr, config.stellarNetworkPassphrase);
  } catch {
    throw new SponsorPolicyError("SPONSOR_INVALID_XDR", "The wallet envelope could not be decoded.", 400);
  }
  if (transaction instanceof FeeBumpTransaction) {
    refuse("SPONSOR_ALREADY_BUMPED", "Already sponsored envelopes are not accepted.");
  }
  const op = transaction.operations[0];
  if (transaction.operations.length !== 1 || op?.type !== "invokeHostFunction" || op.source) {
    refuse("SPONSOR_OPERATION", "Sponsorship requires one Soroban operation without a separate source.");
  }

  const auth = op.auth?.[0];
  if (op.auth?.length !== 1 || !auth || auth.credentials.type !== "sorobanCredentialsAddress" ||
      auth.rootInvocation.subInvocations.length !== 0) {
    refuse("SPONSOR_AUTHORIZATION", "The operation must carry exactly its own address authorization.");
  }
  const authorized = auth.rootInvocation.function;
  const signer = Address.fromScAddress(auth.credentials.address.address).toString();
  let classification: SponsoredCall["classification"];
  let caller: string;

  if (op.func.type === "hostFunctionTypeCreateContractV2") {
    const create = op.func.createContractV2;
    const executable = create.executable;
    const preimage = create.contractIdPreimage;
    if (preimage.type !== "contractIdPreimageFromAddress" ||
        Address.fromScAddress(preimage.fromAddress.address).toString() !== config.passkeyDeployFactory ||
        signer !== config.passkeyDeployFactory) {
      refuse("SPONSOR_FACTORY", "Only the configured wallet deployer is eligible.");
    }
    if (executable.type !== "contractExecutableWasm" ||
        executable.wasmHash.toString() !== config.passkeyWalletWasmHash) {
      refuse("SPONSOR_WASM", "The wallet deployment does not use the approved Wasm.");
    }
    if (authorized.type !== "sorobanAuthorizedFunctionTypeCreateContractV2HostFn" ||
        authorized.createContractV2HostFn.toXdr("base64") !== create.toXdr("base64")) {
      refuse("SPONSOR_AUTHORIZATION", "The wallet configuration must match its deployment authorization.");
    }
    classification = "wallet_deploy";
    caller = wallet ?? `ip:${createHash("sha256").update(ip).digest("hex")}`;
  } else if (op.func.type === "hostFunctionTypeInvokeContract") {
    const invoke = op.func.invokeContract;
    const target = Address.fromScAddress(invoke.contractAddress).toString();
    const method = invoke.functionName.toString();
    if (!config.passkeySponsoredCalls.includes(`${target}:${method}`)) {
      refuse("SPONSOR_CONTRACT", "Pactly does not sponsor this contract and method.");
    }
    if (!wallet || !StrKey.isValidContract(signer) || passkeyKitRailKeypair(signer).publicKey() !== wallet) {
      refuse("SPONSOR_CALLER", "Sign in with the wallet authorizing this contract call.");
    }
    if (authorized.type !== "sorobanAuthorizedFunctionTypeContractFn" ||
        authorized.contractFn.toXdr("base64") !== invoke.toXdr("base64")) {
      refuse("SPONSOR_AUTHORIZATION", "The contract call must match its authorization.");
    }
    classification = "app_contract_call";
    caller = wallet;
  } else {
    refuse("SPONSOR_OPERATION", "Pactly sponsors wallet deployments and approved contract calls.");
  }

  const id = createHash("sha256").update(op.func.toXdr()).update(auth.toXdr()).digest("hex");
  return { operation: op, classification, caller, id };
}
