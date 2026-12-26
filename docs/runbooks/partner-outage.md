# Partner outage

**Symptom:** Stellar Horizon, Soroban RPC, or Trustless Work calls fail or time out. **Check:** query `/health`, check the partner's public status page, and verify DNS/TLS reachability from the deployment. **Safe action:** wait for the partner or use the configured retry path; report affected booking ids and timestamps. **Do not:** switch networks, rotate credentials, or repeat a value-moving request without checking its transaction/result first. Notify the deployment operator and partner support.
