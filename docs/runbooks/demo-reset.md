# Demo reset

**Symptom:** local demo data is inconsistent or a rehearsal needs a clean database. **Check:** confirm the backend is local and identify any data that must be retained. **Safe action:** stop the local backend, back up anything needed, then run `npm run demo:reset`; start the backend again so it opens the recreated database. **Do not:** run this against a hosted or production database. Tell demo participants that local bookings and accounts were reset.
