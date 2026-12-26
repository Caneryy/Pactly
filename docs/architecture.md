# Pactly Architecture

Pactly is a trust-backed booking marketplace. A client picks a shop slot, pays a deposit into a Soroban escrow, and the provider receives the balance when the appointment is completed. Pactly never takes custody of the deposit.

## System map

```mermaid
flowchart LR
  Client[Browser client] -->|JSON over HTTP| App[Hono app / backend/src/app.ts]
  Provider[Provider panel] -->|JSON over HTTP| App
  App --> Services[Service layer]
  Services --> DB[(SQLite)]
  Services --> Escrow[Escrow adapter interface]
  Escrow --> TW[Trustless Work API]
  Escrow --> Chain[(Stellar / Soroban)]
  Services --> Anchor[SEP-6 / SEP-10 / SEP-12 / SEP-38 anchor]
  DB --> FTS[(provider_search FTS5)]
  Services --> Email[EmailTransport]
  Email --> Log[Log transport in development]
  Email --> HTTP[HTTP forward transport in production]
  Reconciler[Escrow reconciler] --> Chain
  Reconciler --> DB
```

## Layers

- **Routes (`backend/src/app.ts`)**: HTTP boundary, auth middleware, query parsing, status codes and the `{ code, message, details? }` error envelope.
- **Services (`backend/src/services/`)**: booking lifecycle, availability, provider profile/discovery, local deposit, cash-out, email templates and notification policy.
- **Database (`backend/src/db/`)**: Drizzle schema, raw hand-written migrations in `migrations.ts`, and focused read/write helpers.
- **Escrow boundary (`backend/src/escrow/`)**: vendor-neutral `EscrowAdapter`; only the Trustless Work implementation talks to the vendor API. Every mutate method returns unsigned XDR.
- **Chain jobs (`backend/src/runner.ts`, `chain/`, `escrow/trustless-work/reconciler.ts`)**: reconcile confirmed chain evidence into `escrow_state` and lifecycle rows.
- **Frontend (`frontend/src/`)**: React pages, API hooks and shared slot/time/money helpers.

## Booking request flow

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant S as Booking service
  participant D as SQLite
  participant E as Escrow adapter
  participant W as Wallet
  C->>A: POST /bookings/hold
  A->>S: createBookingHold
  S->>D: insert booking + hold expiry
  A-->>C: hold details
  C->>A: POST /bookings/:id/lock
  A->>S: lockDeposit
  S->>E: deploy (unsigned XDR)
  E-->>S: contractId + unsignedXdr + txHash
  A-->>C: unsigned deploy XDR
  C->>W: sign deploy
  C->>A: POST /bookings/:id/submit
  A->>S: submitSignedTransaction
  S->>E: submit signed envelope
  S->>D: record deploy submission / contract history
  C->>A: POST /bookings/:id/fund
  A->>S: fundDeposit
  S->>E: fund (unsigned XDR)
  A-->>C: unsigned fund XDR
```

The reconciler, not the API, writes `escrow_state = locked` after it observes chain-confirmed funding.

## Search architecture

Discovery text search uses SQLite FTS5 (`provider_search`). Stored fields and queries pass through the same Turkish-aware normaliser in `backend/src/lib/searchText.ts`; FTS query tokens are quoted and prefix-matched, so user input never becomes raw FTS syntax. Profile write paths sync the index, delete triggers remove stale rows, and `npm run search:rebuild -w backend` rebuilds it from source tables.

## Email architecture

`services/emailNotifications.ts` owns verified addresses, EN/TR templates, calendar attachments, unsubscribe preferences and bounce/complaint handling. All delivery goes through the `EmailTransport` interface in `services/emailTransport.ts`; development defaults to a log-only transport.

## Documentation index

- [Booking lifecycle](booking-lifecycle.md)
- [Money and amounts](money.md)
- [Escrow contract boundary](contract.md)
