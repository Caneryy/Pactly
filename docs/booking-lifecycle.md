# Booking Lifecycle

This document is the source of truth for booking states and transitions. The diagram and the transition table below must have the same edges; `backend/test/diagram-consistency.test.ts` checks this in the backend test suite.

## Escrow states

`ESCROW_STATES` in `backend/src/db/schema.ts` is `locked | disputed | released | refunded`. A booking before escrow funding uses pseudo-states `hold`, `expired` and `cancelled` (an unpaid hold released by decline/expiry).

```mermaid
stateDiagram-v2
  hold --> locked: deposit funded on chain
  hold --> expired: hold window passes
  hold --> cancelled: shop declines or shop closes date
  locked --> released: appointment completed, approved and provider releases
  locked --> refunded: client cancels inside policy or resolver refunds
  locked --> disputed: client or provider opens dispute
  disputed --> released: resolver pays provider
  disputed --> refunded: resolver refunds client
  released --> released: terminal
  refunded --> refunded: terminal
```

## Transition table

| From | Event | To |
| --- | --- | --- |
| hold | deposit funded on chain | locked |
| hold | hold window passes | expired |
| hold | shop declines or shop closes date | cancelled |
| locked | appointment completed, approved and provider releases | released |
| locked | client cancels inside policy or resolver refunds | refunded |
| locked | client or provider opens dispute | disputed |
| disputed | resolver pays provider | released |
| disputed | resolver refunds client | refunded |
| released | terminal | released |
| refunded | terminal | refunded |

## Lifecycle actions

Escrow lifecycle actions recorded by the reconciler are finer grained than `escrow_state`: `funded`, `completed`, `approved`, `released`, `disputed`, `resolved`. They drive the pending-action hint in booking views while `escrow_state` remains the single terminal-state field.

## Balance states

`BALANCE_STATES` is `unpaid | paid_platform | paid_cash`. The balance is outside escrow: the client pays the shop directly in cash (`paid_cash`) or through Pactly's Stellar payment (`paid_platform`), before or after the appointment as the shop allows.

## Hold rules

- A hold lasts ten minutes plus any local-currency deposit extension.
- Active holds are excluded from public availability and from other clients' slot lists.
- Expired, unlocked holds are listed as expired holds, never as funded bookings.
- Declining or closing a date releases only unpaid holds; funded bookings stay locked for resolution.
- Suspending a shop stops new holds and new locks, but existing bookings still load.

## Notifications

Locked, rescheduled and cancelled bookings can send verified email notifications with an attached `.ics` calendar file. The release path keeps the existing `mailto:` draft for the client's own email client; it is not replaced by the notification transport.
