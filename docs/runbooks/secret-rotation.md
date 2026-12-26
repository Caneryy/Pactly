# Signing secret rotation

**Symptom:** `PACTLY_AUTH_SIGNING_SECRET` is exposed, rejected, or must be changed. **Check:** confirm the deployment's secret manager entry and current session impact without echoing the value. **Safe action:** the security/deployment owner generates a new high-entropy secret, updates the secret manager, deploys it through the standard release path, and verifies sign-in. Expect existing signed sessions to require a fresh login. **Do not:** put secrets in `.env.example`, shell history, logs, chat, or commits. Notify the security owner and revoke the exposed value.
