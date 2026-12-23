# What this fake assumes about Trustless Work

Every guess the fake makes about the real service is listed here. When the real
API turns out to behave differently, change the fake and this file together.

**Known** means it was read from the installed `@trustless-work/escrow-js@1.0.0-beta.1`
or seen on a live call. **Assumed** means nobody has checked it against the service.

## Transport

| Behaviour | Basis |
|---|---|
| Routes, HTTP methods and payload field names | Known: the SDK's REST client |
| `x-api-key` carries the key; a bad key is `401 AUTH_INVALID_CREDENTIAL` | Known: live call, 2026-09-20 |
| Errors are RFC 9457 Problem Details with a top-level `code` | Known: SDK types |
| The names of the `ESCROW_*` codes | Known: the SDK's `ESCROW_ERROR_CODES` |
| Which code, and which HTTP status (404 or 409, 403 for a wrong role), each refusal uses | Assumed |
| A path under the wrong prefix is a bare 404 without Problem Details | Known: live call to the `dev.` host |

## Amounts

| Behaviour | Basis |
|---|---|
| Payload amounts are decimal numbers (`1.5`), read amounts are decimal strings (`"1.5"`) | Known: the SDK's README |
| More than 7 decimals is a validation error | Assumed |

## Escrow rules

| Behaviour | Basis |
|---|---|
| Building never changes state; only a submitted transaction does | Known: build and send are separate calls |
| An escrow does not exist until its deploy is submitted | Assumed |
| A milestone starts as `pending`; approval does not need it to be `completed` first | Assumed: Pactly's own approve route allows it |
| Complete, approve, release and dispute need a balance of at least the escrow amount | Assumed, and possibly stricter than the service |
| Release needs every milestone approved and no open dispute | Assumed from the error codes |
| Any role except the dispute resolver can open a dispute | Assumed from the error codes |
| Distributions of a resolve must add up to the whole balance | Assumed from `ESCROW_DISTRIBUTIONS_MUST_EQUAL_BALANCE` |
| A resolved escrow reads as `status: "released"`, balance `0`, `dispute.resolved: true`, `dispute.isDisputed: false` | Assumed |
| Funding twice adds to the balance twice | Assumed |

## Submitting

| Behaviour | Basis |
|---|---|
| The rules are checked again when the transaction is submitted, so the second of two competing actions is refused | Assumed: the contract would refuse it |
| Submitting the same signed transaction twice returns the first result and applies it once | Assumed: Stellar RPC reports a duplicate |
| `lastLedgerSeq` rises by at least one on every change | Assumed; the reconciler depends on it |
| Lists are ordered by creation, with an opaque `nextCursor` | Known shape, assumed order |

## Not simulated

- Soroban execution. An envelope is a classic transaction with one `manageData`
  operation that names the action. It decodes and signs like the real one, but
  it means nothing on a network.
- Token balances, trustlines and fees. A client can "fund" with money it does not have.
- Transaction expiry, sequence numbers and indexer lag.
- Persistence. Stopping the fake forgets every escrow.
