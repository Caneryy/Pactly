# Ledger and database drift

**Symptom:** the booking view and testnet escrow disagree. **Check:** compare the contract id and ledger transaction in the booking proof with the contract read model; run `npm run -w backend db:check` against a local copy and `npm run -w backend audit:verify` for the audit chain. **Safe action:** let the reconciler run after confirming Trustless Work is reachable, then re-read the booking. **Do not:** edit `escrow_state` directly or replay an old settlement transaction. Tell the deployment operator with booking id, contract id, and ledger sequence only.
