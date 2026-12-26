# Money and Amounts

## Units

- Every backend amount is an integer string in the asset's smallest unit (USDC has 7 decimal places on Stellar, so `10000000` means `1.0000000 USDC`). Amounts are never JavaScript floats in storage or API payloads.
- Display currency is Turkish lira (TRY) or the configured anchor currency. Conversion to/from display uses the SEP-38 indicative quote and explicit decimal helpers in `frontend/src/lib/money.ts`.
- Deposit formula: `deposit = floor(price * depositRateBps / 10000)` using `BigInt`; a deposit that floors to zero is rejected when saving rules.

## Money flow

```mermaid
flowchart TD
  Price[Session price] --> Deposit[Deposit = floor price * rate / 10000]
  Price --> Balance[Balance = price - deposit]
  Deposit --> Hold[10-minute hold]
  Hold --> Local[SEP-6 local currency bank transfer]
  Local --> Escrow[USDC deposit funded into Soroban escrow]
  Deposit --> Escrow
  Escrow --> Released[Released to provider]
  Escrow --> Refunded[Refunded to client]
  Balance --> PaidPlatform[paid_platform via Stellar payment]
  Balance --> PaidCash[paid_cash in person]
  Price --> CashOut[Provider cash-out through SEP-6 anchor]
```

## Deposit states

```mermaid
stateDiagram-v2
  unpaid_hold --> funded: chain confirms fund transaction
  funded --> locked: reconciler records locked escrow
  locked --> released: provider releases after completion and approval
  locked --> disputed: either party opens dispute
  locked --> refunded: resolver or policy refunds client
  disputed --> released: resolver pays provider
  disputed --> refunded: resolver refunds client
```

## Local currency deposit rail

1. `POST /bookings/:id/deposit/local` validates the amount against anchor limits and opens a SEP-6 deposit transaction.
2. The client authenticates to the anchor with SEP-10 and passes SEP-12 customer checks.
3. A quote from SEP-38 is checked for freshness and amount before the bank details are shown.
4. While the anchor reports the transfer pending, the hold is extended.
5. On completion the deposit path funds the escrow; the client can also pay with existing USDC after a trustline check.

## Cash-out

Provider balances can be withdrawn through the anchor cash-out flow. Cash-out records separate anchor status from booking escrow state, and never mutates a booking's `escrow_state`.

## Invariants

- No negative amounts and no fractional smallest units.
- `deposit + balance = price` for every booking at hold creation.
- A balance cannot be paid twice; `balance_state` transitions only from `unpaid`.
- Money movement is only ever requested with unsigned XDR built for the assigned signer; the backend never holds a private key.
