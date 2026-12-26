# Escrow Contract Boundary

Pactly uses a single Soroban escrow contract (`contracts/escrow/`) per booking, accessed only through the vendor-neutral `EscrowAdapter` interface in `backend/src/escrow/interface.ts`. The Trustless Work implementation lives under `backend/src/escrow/trustless-work/`.

## Roles

| Role | Party | Capability |
| --- | --- | --- |
| Funder / Approver | Client | Funds deposit, approves completion |
| Service provider / Release signer / Receiver | Provider | Completes milestone, releases funds, receives funds |
| Platform / Dispute resolver | Pactly | Resolves an open dispute after either party disputes |

## Contract lifecycle

```mermaid
stateDiagram-v2
  deployed --> funded: client funds
  funded --> completed: provider marks milestone complete
  completed --> approved: client approves
  approved --> released: provider releases
  funded --> disputed: client or provider disputes
  completed --> disputed: client or provider disputes
  approved --> disputed: client or provider disputes
  disputed --> released: resolver pays provider
  disputed --> refunded: resolver refunds client
```

## Contract transition table

| From | Event | To |
| --- | --- | --- |
| deployed | client funds | funded |
| funded | provider marks milestone complete | completed |
| completed | client approves | approved |
| approved | provider releases | released |
| funded | client or provider disputes | disputed |
| completed | client or provider disputes | disputed |
| approved | client or provider disputes | disputed |
| disputed | resolver pays provider | released |
| disputed | resolver refunds client | refunded |

## Adapter methods

`EscrowAdapter` exposes `deploy`, `fund`, `complete`, `approve`, `release`, `startDispute`, `resolveDispute` and `submit`. Each mutate method returns an unsigned XDR string plus identifiers; the backend or wallet signs it and `submit` relays the signed envelope.

## Errors and events

- Contract errors are defined in `contracts/escrow/src/error.rs`. `InvalidState` rejects a transition that is not allowed from the booking's current state.
- On-chain events are defined in `contracts/escrow/src/events.rs`; the reconciler consumes confirmed events and writes booking lifecycle rows and `escrow_state`.
- `escrow_state` is only written by the reconciler from chain evidence, never invented by an API route. `lockDeposit` and `fundDeposit` only build unsigned XDR.

## Safety rules

- The backend never holds or requests a private key for contract calls.
- A signed envelope is relayed only when its hash matches the stored hash for that booking and action.
- Disputes are never auto-resolved by a deadline; only an explicit Pactly resolver decision calls `resolveDispute`.
- Every contract deployment is kept in `escrow_contract_deployments`, so an abandoned retry does not erase earlier contract ids.
