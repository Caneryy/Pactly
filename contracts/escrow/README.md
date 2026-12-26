# Pactly escrow contract

The Soroban escrow contract (`pactly-escrow`) holds a booking deposit until it
is released, cancelled or claimed. The Rust toolchain is pinned in
[`rust-toolchain.toml`](../../rust-toolchain.toml), including the
`wasm32v1-none` target.

## Checks

Run these from the repository root:

```bash
# Formatting check (fails on any unformatted line)
npm run contracts:fmt
# Equivalent: cargo fmt --manifest-path contracts/escrow/Cargo.toml --all -- --check

# Lints, with warnings denied
npm run contracts:clippy
# Equivalent: cargo clippy --manifest-path contracts/escrow/Cargo.toml --all-targets -- -D warnings

# Release wasm quality gate:
# - builds the release wasm twice on the pinned toolchain
# - prints its size in bytes and its SHA-256 digest
# - fails if the two builds differ (not reproducible)
# - fails if the size is over contracts/escrow/wasm-budget.json
# - writes contracts/escrow/target/contracts-build-report.txt
npm run contracts:gate

# All contract checks in order
npm run contracts:quality

# Unit, property and fixture tests
npm run contracts:test
```

`npm run contracts:gate` checks that `cargo` is installed and that the
`wasm32v1-none` target is installed, and fails with the exact `rustup target add
wasm32v1-none` command when it is not. After the crate dependencies are
fetched (`cargo fetch --manifest-path contracts/escrow/Cargo.toml --locked`),
the script needs no network access; the quality workflow sets
`CARGO_NET_OFFLINE=true` after fetching.

### Wasm size budget

The budget lives in [`wasm-budget.json`](./wasm-budget.json) as `maxBytes`,
`toleranceBytes` and a one-line `reason`. The gate script only reads it and
never changes it. Update the file by hand, with a one-line reason, when a size
change is intended.

## Golden encoding fixtures

`contracts/escrow/src/encoding_fixtures.txt` pins the stored `Booking` and
`DataKey` XDR encodings and records the Soroban SDK version that produced them
(`soroban-sdk 27.0.6`, pinned exactly in `Cargo.toml`). A fixture changes only
together with a storage migration or a version bump, and never silently.
To regenerate the fixtures deliberately and print the diff:

```bash
cargo test --manifest-path contracts/escrow/Cargo.toml -- --ignored regenerate_encoding_fixtures
```
