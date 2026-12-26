# Operator runbooks

Use these pages with a local checkout and a testnet account. Do not paste secrets, signing material, or full customer payloads into tickets. On hosted deployments, run read-only checks first and ask the deployment owner before any action that moves funds or replaces production data.

- [Stuck hold or funding](stuck-hold.md)
- [Ledger and database drift](state-drift.md)
- [Reconciler or event worker stalled](workers.md)
- [Anchor deposit or cash-out stuck](anchor.md)
- [Partner outage](partner-outage.md)
- [Database restore](database-restore.md)
- [Signing secret rotation](secret-rotation.md)
- [Pause contract bookings](pause-contract.md)
- [Demo reset](demo-reset.md)

Startup and shutdown: `backend/src/boot.ts` opens the database, checks integrity, starts the leased runner, and closes the runner/database/lock in `shutdown()`. The integrity failure log in `backend/src/runner.ts` names the `Database integrity check failed` condition and the restore command. For a SIGTERM/SIGINT shutdown, use the deployment's normal graceful-stop path; do not delete the database lock while the process remains alive.
