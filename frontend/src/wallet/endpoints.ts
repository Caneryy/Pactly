/** Every host outside Pactly's own origin that the app is configured to use.
 * The Content-Security-Policy's `connect-src` is built from these
 * (`frontend/csp.ts`), so a new host has to be added here to be reachable. */
export const RPC_URL = "https://soroban-testnet.stellar.org";
/** Passkey Kit's testnet wallet indexer (`MercuryIndexer.forNetwork`). */
export const WALLET_INDEXER_URL = "https://testnet.mercurydata.app";
/** The backend's `ANCHOR_HOME_DOMAIN` default. */
export const ANCHOR_HOME_DOMAIN = "tr-mock-anchor.fly.dev";
/** Issue #254: the host that serves the anchor's SEP-24 interactive page.
 * Kept separate so a deployment whose interactive server lives on another
 * host can allow it in the CSP without changing the pool's home domain. */
export const ANCHOR_INTERACTIVE_DOMAIN = "tr-mock-anchor.fly.dev";
