import { rpc } from "@stellar/stellar-sdk";

/** Plain HTTP is accepted from this machine only, for a local network. */
export function createRpcServer(rpcUrl: string): rpc.Server {
  const { protocol, hostname } = new URL(rpcUrl);
  return new rpc.Server(rpcUrl, { allowHttp: protocol === "http:" && ["127.0.0.1", "localhost"].includes(hostname) });
}
