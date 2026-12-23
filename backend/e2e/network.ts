/** A throwaway local Stellar network (core, RPC and friendbot) in a container. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Keypair } from "@stellar/stellar-sdk";

import { createRpcServer } from "../src/chain/rpcServer.js";

/** Pinned, so a new image never changes the result of an unrelated pull request. */
const IMAGE = "stellar/quickstart:v697-b1725.1-latest";
const LABEL = "pactly-e2e.expires";
/** Longer than any run. A container still there after this was left behind. */
const LIFETIME_SECONDS = 60 * 60;
const READY_TIMEOUT_MS = 4 * 60_000;

export interface LocalNetwork {
  rpcUrl: string;
  friendbotUrl: string;
  stop(): void;
}

/** The first container runtime that is installed *and* running. */
export function findContainerRuntime(): string | undefined {
  return ["docker", "podman"].find((command) => spawnSync(command, ["info"], { stdio: "ignore" }).status === 0);
}

function run(runtime: string, ...args: string[]): string {
  const result = spawnSync(runtime, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) throw new Error(`${runtime} ${args[0]} failed: ${result.stderr || result.error?.message}`);
  return result.stdout.trim();
}

/** Removes what an interrupted run left behind, and never a run in progress. */
function removeExpiredContainers(runtime: string): void {
  const listed = run(runtime, "ps", "--all", "--filter", `label=${LABEL}`, "--format", `{{.ID}} {{.Label "${LABEL}"}}`);
  for (const line of listed.split("\n").filter(Boolean)) {
    const [id, expires] = line.split(" ");
    if (id && Number(expires) < Date.now() / 1000) run(runtime, "rm", "--force", id);
  }
}

export async function startLocalNetwork(runtime: string): Promise<LocalNetwork> {
  removeExpiredContainers(runtime);
  const name = `pactly-e2e-${process.pid}-${randomBytes(4).toString("hex")}`;
  const expires = Math.floor(Date.now() / 1000) + LIFETIME_SECONDS;
  // Without a host port the runtime picks a free one, so two runs never collide.
  run(runtime, "run", "--detach", "--rm", "--name", name, "--label", `${LABEL}=${expires}`, "--publish", "127.0.0.1::8000", IMAGE, "--local");
  const stop = (): void => {
    spawnSync(runtime, ["rm", "--force", name], { stdio: "ignore" });
  };
  try {
    const port = run(runtime, "port", name, "8000/tcp").split("\n")[0]?.split(":").at(-1);
    const base = `http://127.0.0.1:${port}`;
    const network: LocalNetwork = { rpcUrl: `${base}/rpc`, friendbotUrl: `${base}/friendbot`, stop };
    await waitUntilReady(network);
    return network;
  } catch (error) {
    console.error(spawnSync(runtime, ["logs", "--tail", "60", name], { encoding: "utf8" }).stdout);
    stop();
    throw error;
  }
}

/** Ready means that an account can be created and then read back. The parts
 * of the network come up at different times, and only this needs them all. */
async function waitUntilReady(network: LocalNetwork): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  const probe = Keypair.random().publicKey();
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const health = await createRpcServer(network.rpcUrl).getHealth();
      if (health.status === "healthy") {
        await fundAccount(network, probe);
        return;
      }
      last = `RPC is ${health.status}`;
    } catch (error) {
      last = error;
    }
    await delay(1_000);
  }
  throw new Error(`The local network was not ready after ${READY_TIMEOUT_MS / 1000} seconds. Last answer: ${String(last)}`);
}

export async function fundAccount(network: Pick<LocalNetwork, "rpcUrl" | "friendbotUrl">, publicKey: string): Promise<void> {
  const response = await fetch(`${network.friendbotUrl}?addr=${publicKey}`);
  const body = await response.text();
  if (!response.ok && !/already/i.test(body)) throw new Error(`Friendbot answered ${response.status}: ${body.slice(0, 200)}`);
  const server = createRpcServer(network.rpcUrl);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await server.getAccount(publicKey).then(() => true, () => false)) return;
    await delay(500);
  }
  throw new Error(`Account ${publicKey} was funded but never appeared on the RPC server`);
}
