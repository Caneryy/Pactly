import { Address, rpc, xdr } from "@stellar/stellar-sdk";
import { config } from "../config.js";

export type ReadWalletSigner = (contractId: string, id: string) => Promise<Uint8Array | null>;

/** Passkey Kit's storage encodes a Secp256r1 SignerKey as [symbol, credential ID].
 * Read the same contract instance and both key durabilities at one ledger. */
export const readWalletSigner: ReadWalletSigner = async (contractId, id) => {
  const server = new rpc.Server(config.sorobanRpcUrl, { timeout: 2_000 });
  const contract = Address.fromString(contractId).toScAddress();
  const signerKey = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Secp256r1"), xdr.ScVal.scvBytes(Buffer.from(id, "base64url"))]);
  const ledgerKey = (key: xdr.ScVal, durability: xdr.ContractDataDurability) =>
    xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability }));
  const instanceKey = ledgerKey(xdr.ScVal.scvLedgerKeyContractInstance(), xdr.ContractDataDurability.persistent);
  const temporaryKey = ledgerKey(signerKey, xdr.ContractDataDurability.temporary);
  const persistentKey = ledgerKey(signerKey, xdr.ContractDataDurability.persistent);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { latestLedger, entries } = await server.getLedgerEntries(instanceKey, temporaryKey, persistentKey);
    const valueOf = (key: xdr.LedgerKey) => {
      const entry = entries.find(row => row.key.toXdr("base64") === key.toXdr("base64"));
      return entry?.val.type === "contractData" &&
        (entry.liveUntilLedgerSeq === undefined || entry.liveUntilLedgerSeq >= latestLedger)
        ? entry.val.contractData.val : undefined;
    };
    const instance = valueOf(instanceKey);
    if (!instance) {
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 350));
      continue;
    }
    if (instance.type !== "scvContractInstance" ||
        instance.instance.executable.type !== "contractExecutableWasm" ||
        instance.instance.executable.wasmHash.toString() !== config.passkeyWalletWasmHash) return null;

    const signer = valueOf(temporaryKey) ?? valueOf(persistentKey);
    if (!signer) {
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 350));
      continue;
    }
    if (signer.type !== "scvVec" || signer.vec?.length !== 4) return null;
    const [tag, key, expiration] = signer.vec;
    if (tag?.type !== "scvSymbol" || tag.sym.toString() !== "Secp256r1" || key?.type !== "scvBytes" ||
        expiration?.type !== "scvVec" || expiration.vec?.length !== 1) return null;
    const expires = expiration.vec[0];
    if (!expires || (expires.type !== "scvVoid" &&
        (expires.type !== "scvU64" || expires.u64 <= BigInt(Math.floor(Date.now() / 1000))))) return null;
    return key.bytes.toBytes();
  }
  return null;
};
