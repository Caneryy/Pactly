import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The single place where environment variables are read (see ARCHITECTURE-SPINE.md,
 * "Configuration"). Every other module imports `config` from here and never touches
 * `process.env` directly.
 *
 * Values come from the process environment, or from the repository-root `.env` file
 * when one exists. Variables already set in the environment win over the file.
 * `PACTLY_ENV_FILE` points at a different file instead (tests use it to stay isolated
 * from a developer's real `.env`).
 */

// backend/src/config.ts and backend/dist/config.js both sit one level below backend/.
const backendDir = fileURLToPath(new URL("../", import.meta.url));
const envFile = process.env.PACTLY_ENV_FILE ?? resolve(backendDir, "../.env");
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** A variable that must be set to a non-empty value. */
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new ConfigError(`Missing required environment variable ${name} (see .env.example)`);
  }
  return value.trim();
}

/**
 * A variable that must be declared but may be empty, because its value only exists
 * after a later setup step (for example the contract id, written by Story 1.7).
 */
function declared(name: string): string {
  const value = process.env[name];
  if (value === undefined) {
    throw new ConfigError(
      `Missing required environment variable ${name} (see .env.example; it may be empty for now)`,
    );
  }
  return value.trim();
}

function port(name: string): number {
  const raw = required(name);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new ConfigError(`Environment variable ${name} must be a TCP port, got "${raw}"`);
  }
  return value;
}

function list(name: string): string[] {
  return declared(name)
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** A variable that may be absent or empty, falling back to `fallback` --
 * for the passkey/custodial-account knobs (see `.env.example`), every one
 * of which has a local-dev default so an existing `.env` (and every test
 * fixture's temp env file) keeps working without being touched. */
function optional(name: string, fallback: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  return value.trim();
}

/** {@link optional}, split on commas like {@link list}. */
function optionalList(name: string, fallback: string): string[] {
  return optional(name, fallback)
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** Vite's dev server, under both names a browser may use for it. */
const LOCAL_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];

function isLocalOrigin(origin: string): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);
}

/** Origins of other sites that may call the API: the variable's own list, or
 * the passkey origins when it is not set. Local origins count only while the
 * passkey relying party is `localhost`. */
function allowedOrigins(name: string, passkeyRpId: string, passkeyRpOrigins: string[]): string[] {
  const origins = optionalList(name, passkeyRpOrigins.join(",")).map((value) => {
    const url = URL.canParse(value) ? new URL(value) : undefined;
    if (!url || !["http:", "https:"].includes(url.protocol) || url.href !== `${url.origin}/`) {
      throw new ConfigError(`Environment variable ${name} must list origins such as https://app.example, got "${value}"`);
    }
    return url.origin;
  });
  return passkeyRpId === "localhost"
    ? [...new Set([...origins, ...LOCAL_ORIGINS])]
    : [...new Set(origins)].filter((origin) => !isLocalOrigin(origin));
}

/** An optional positive integer, falling back to `fallback` when absent or
 * empty -- for the rate-limit knobs, so an existing `.env` keeps booting. */
function optionalPositiveInt(name: string, fallback: number): number {
  const raw = optional(name, String(fallback));
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new ConfigError(`Environment variable ${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

/** An optional `true`/`false`, falling back to `fallback`. */
function optionalBoolean(name: string, fallback: boolean): boolean {
  const raw = optional(name, String(fallback)).toLowerCase();
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new ConfigError(`Environment variable ${name} must be true or false, got "${raw}"`);
}

/** An optional path, resolved against backend/ when relative; `""` when unset. */
function optionalPath(name: string): string {
  const value = optional(name, "");
  if (value === "") return "";
  return isAbsolute(value) ? value : resolve(backendDir, value);
}

function databasePath(name: string): string {
  const value = required(name);
  return isAbsolute(value) ? value : resolve(backendDir, value);
}

/** Same as {@link required}, plus a minimum length -- for a secret this
 * codebase derives cryptographic key material from directly (both the
 * Pactly JWT's HMAC key and its own SEP-10 server keypair; see
 * `auth/challenge.ts`), a short value is a full authentication bypass on
 * both, not merely a weak one. 32 characters is a reasonable floor for an
 * HMAC-256 key. */
function secret(name: string, minLength: number): string {
  const value = required(name);
  if (value.length < minLength) {
    throw new ConfigError(`Environment variable ${name} must be at least ${minLength} characters long`);
  }
  return value;
}

export interface Config {
  backendPort: number;
  stellarNetworkPassphrase: string;
  sorobanRpcUrl: string;
  /** Horizon server for account, trustline and path-finding reads. Falls
   * back to the network's public Horizon when `HORIZON_URL` is unset. */
  horizonUrl: string;
  anchorHomeDomain: string;
  /** Issue #254: which local-currency pay-in rail to use when an anchor
   * advertises both. `"auto"` prefers SEP-6 and falls back to SEP-24;
   * `"sep6"`/`"sep24"` force one rail. */
  anchorDepositRail: "auto" | "sep6" | "sep24";
  /** The domain Pactly's own SEP-10-shaped challenge is issued under (AD-5)
   * -- never the anchor's home domain, which is `anchorHomeDomain` above. */
  pactlyHomeDomain: string;
  /** Signs Pactly's own JWT (via `jose`) and, domain-separated, derives the
   * server keypair Pactly's own challenge is issued and verified under (see
   * `auth/challenge.ts`). Never the anchor's key. */
  pactlyAuthSigningSecret: string;
  /** Empty until the escrow contract is deployed (Story 1.7). */
  escrowContractId: string;
  /** Stellar account ids granted the `admin` role (AD-12). */
  adminWallets: string[];
  /** Trustless Work's Core v2 API base URL (Story 2.6). Empty until Story
   * 1.8's blocked live ACs are unblocked with a real operator key -- the
   * adapter refuses before any network access when this is empty, same
   * discipline as `escrowContractId` above. */
  trustlessWorkApiUrl: string;
  /** `x-api-key` header value for the Trustless Work API. Empty until a
   * real operator key exists. */
  trustlessWorkApiKey: string;
  /** Attribution header value (`X-TW-Platform`) identifying Pactly to
   * Trustless Work -- provided by the operator's TW account, not invented
   * here. May be empty (the adapter omits the header rather than sending
   * one that is blank). */
  trustlessWorkPlatformId: string;
  /** Pactly's own Stellar account (G...) used for every Trustless Work
   * role Pactly itself holds: platform, dispute resolver, and (Story 2.6's
   * own admin-role decision -- see `escrow/trustless-work/client.ts`)
   * admin. Signing itself is out of this story's scope; only the address
   * is needed to build unsigned XDR naming Pactly correctly. */
  trustlessWorkPlatformAddress: string;
  /** Absolute path; a relative DATABASE_PATH is resolved against backend/. */
  databasePath: string;
  /** Passkey pivot: the key material every custodial account secret is
   * encrypted under (`custodial/keys.ts`, AES-256-GCM; the actual key is a
   * sha256 of this). Empty means "derive from `pactlyAuthSigningSecret`
   * under a fixed prefix" so local dev keeps working with no new variable
   * -- a real deployment sets its own, so rotating the JWT secret never
   * silently locks every custodial account. */
  custodialEncryptionKey: string;
  /** Testnet friendbot, used once per custodial account to fund it
   * (`custodial/funding.ts`). */
  friendbotUrl: string;
  /** WebAuthn relying-party id -- the frontend's own host (no scheme, no
   * port), `localhost` in dev. */
  passkeyRpId: string;
  /** Every origin a passkey ceremony may be completed from (scheme + host
   * + port) -- `http://localhost:5173` in dev; a comma list is allowed. */
  passkeyRpOrigins: string[];
  /** Other sites that may call the API from a browser (`http/cors.ts`).
   * The app's own origin does not need to be listed. */
  allowedOrigins: string[];
  passkeyWalletWasmHash: string;
  passkeyDeployFactory: string;
  passkeySponsoredCalls: string[];
  passkeySponsorSecret: string;
  passkeySponsorMaxFee: number;
  passkeySponsorDailyBudget: number;
  rateLimitSponsorDeployMax: number;
  rateLimitSponsorWalletMax: number;
  /** Per-IP request limits (`http/rateLimit.ts`). Discovery covers the
   * public browse/search/profile reads; booking covers `/bookings/...` and
   * `/me/bookings`, with a higher default because a booking page polls. */
  rateLimitWindowSeconds: number;
  idempotencyRetentionSeconds: number;
  rateLimitDiscoveryMax: number;
  rateLimitBookingMax: number;
  /** Take the client IP from `X-Forwarded-For`. Defaults on under Vercel
   * (which overwrites that header) and off elsewhere, where a client could
   * set it to anything. */
  trustProxy: boolean;
  /** Outbound HTTP defaults (`http/outbound.ts`): default and maximum per-call
   * timeouts, the streaming response body cap, and the manual redirect limit. */
  outboundRequestTimeoutMs: number;
  outboundMaxRequestTimeoutMs: number;
  outboundMaxResponseBytes: number;
  outboundMaxRedirects: number;
  /** Development-only switches: accept plain `http:` plus loopback hosts, and
   * accept private/reserved-range hosts. Both are false in production. */
  outboundAllowInsecureHttp: boolean;
  outboundAllowPrivateHosts: boolean;
  /** Issue #279: token required by `/metrics`; empty disables token access. */
  metricsToken: string;
  /** Issue #279: comma-separated IP allowlist for `/metrics`. */
  metricsAllowlist: string[];
  /** Issue #278: optional signed webhook for notification delivery. */
  notificationWebhookUrl: string;
  notificationWebhookSecret: string;
  notificationMaxAttempts: number;
  notificationBackoffMs: number;
  /** `native` selects the Pactly contract adapter. Anything else leaves the
   * TTL keeper idle, which is the current Trustless Work deployment. */
  escrowProvider: string;
  /** Secret of the operations account that pays TTL extensions. Empty
   * disables the keeper. Never a user's key. */
  escrowOpsSecret: string;
  /** Extend an entry once its live-until is within this many ledgers. */
  ttlMarginLedgers: number;
  /** Ledger-entry reads per keeper batch. */
  ttlBatchSize: number;
  /** Maximum bookings one keeper tick will touch. */
  ttlTickCeiling: number;
  /** Per-call Trustless Work timeout. */
  trustlessWorkTimeoutMs: number;
  /** Extra attempts after the first for an idempotent Trustless Work read. */
  trustlessWorkReadRetries: number;
  /** Consecutive availability failures that open the breaker. */
  trustlessWorkBreakerThreshold: number;
  /** How long the breaker stays open before a single probe. */
  trustlessWorkBreakerOpenMs: number;
  /** Serverless reconcile is skipped when one completed within this window. */
  trustlessWorkReconcileMinIntervalMs: number;
  /** Maximum `listEscrows` pages followed in one reconcile pass. */
  trustlessWorkListMaxPages: number;
  /** Issue #263: where the runner writes rotating online backups. Empty
   * (the default) turns scheduled backups off; a relative path is resolved
   * against backend/. */
  backupDir: string;
  backupIntervalMinutes: number;
  /** How many rotating backups to keep; older ones are pruned. */
  backupKeep: number;
  /** How often the runner re-checks the database's integrity (it is also
   * checked once at startup). */
  integrityCheckIntervalMinutes: number;
  /** How long a write waits for another connection's lock (ms). */
  sqliteBusyTimeoutMs: number;
  pactlySessionIdleSeconds: number;
  /** Issue #364: email delivery transport ("log" default, "http" forwards to
   * EMAIL_WEBHOOK_URL). */
  emailTransport: string;
  emailFrom: string;
  emailPublicBaseUrl: string;
  emailWebhookUrl: string;
  emailWebhookSecret: string;
}

function loadConfig(): Config {
  const passkeyRpId = optional("PACTLY_RP_ID", "localhost");
  const passkeyRpOrigins = optionalList("PACTLY_RP_ORIGIN", "http://localhost:5173");
  const stellarNetworkPassphrase = required("STELLAR_NETWORK_PASSPHRASE");
  const defaultHorizonUrl = stellarNetworkPassphrase.startsWith("Public Global Stellar Network")
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org";
  return {
    backendPort: port("BACKEND_PORT"),
    stellarNetworkPassphrase,
    sorobanRpcUrl: required("SOROBAN_RPC_URL"),
    horizonUrl: optional("HORIZON_URL", defaultHorizonUrl),
    anchorHomeDomain: required("ANCHOR_HOME_DOMAIN"),
    anchorDepositRail: (() => {
      const value = optional("ANCHOR_DEPOSIT_RAIL", "auto").toLowerCase();
      if (value !== "auto" && value !== "sep6" && value !== "sep24") {
        throw new ConfigError(`Environment variable ANCHOR_DEPOSIT_RAIL must be auto, sep6 or sep24, got "${value}"`);
      }
      return value;
    })(),
    pactlyHomeDomain: required("PACTLY_HOME_DOMAIN"),
    pactlyAuthSigningSecret: secret("PACTLY_AUTH_SIGNING_SECRET", 32),
    escrowContractId: declared("ESCROW_CONTRACT_ID"),
    adminWallets: list("PACTLY_ADMIN_WALLETS"),
    trustlessWorkApiUrl: declared("TRUSTLESS_WORK_API_URL"),
    trustlessWorkApiKey: declared("TRUSTLESS_WORK_API_KEY"),
    trustlessWorkPlatformId: declared("TRUSTLESS_WORK_PLATFORM_ID"),
    trustlessWorkPlatformAddress: declared("TRUSTLESS_WORK_PLATFORM_ADDRESS"),
    databasePath: databasePath("DATABASE_PATH"),
    custodialEncryptionKey: optional("PACTLY_CUSTODIAL_ENCRYPTION_KEY", ""),
    friendbotUrl: optional("FRIENDBOT_URL", "https://friendbot.stellar.org"),
    passkeyRpId,
    passkeyRpOrigins,
    allowedOrigins: allowedOrigins("PACTLY_ALLOWED_ORIGINS", passkeyRpId, passkeyRpOrigins),
    passkeyWalletWasmHash: optional("PASSKEY_WALLET_WASM_HASH", "97ce047884106b1c6c3bb40b8973cc48db1c4dad95c9e20462bf2c701daa764e").toLowerCase(),
    passkeyDeployFactory: optional("PASSKEY_DEPLOY_FACTORY", "GC2C7AWLS2FMFTQAHW3IBUB4ZXVP4E37XNLEF2IK7IVXBB6CMEPCSXFO"),
    passkeySponsoredCalls: optionalList("PASSKEY_SPONSORED_CALLS", ""),
    passkeySponsorSecret: optional("PASSKEY_SPONSOR_SECRET", ""),
    passkeySponsorMaxFee: optionalPositiveInt("PASSKEY_SPONSOR_MAX_FEE", 5_000_000),
    passkeySponsorDailyBudget: optionalPositiveInt("PASSKEY_SPONSOR_DAILY_BUDGET", 100_000_000),
    rateLimitSponsorDeployMax: optionalPositiveInt("PACTLY_RATE_LIMIT_SPONSOR_IP_MAX", 6),
    rateLimitSponsorWalletMax: optionalPositiveInt("PACTLY_RATE_LIMIT_SPONSOR_WALLET_MAX", 12),
    rateLimitWindowSeconds: optionalPositiveInt("PACTLY_RATE_LIMIT_WINDOW_SECONDS", 60),
    idempotencyRetentionSeconds: optionalPositiveInt("PACTLY_IDEMPOTENCY_RETENTION_SECONDS", 86400),
    rateLimitDiscoveryMax: optionalPositiveInt("PACTLY_RATE_LIMIT_DISCOVERY_MAX", 120),
    rateLimitBookingMax: optionalPositiveInt("PACTLY_RATE_LIMIT_BOOKING_MAX", 300),
    trustProxy: optionalBoolean("PACTLY_TRUST_PROXY", process.env.VERCEL === "1"),
    outboundRequestTimeoutMs: optionalPositiveInt("PACTLY_OUTBOUND_TIMEOUT_MS", 10_000),
    outboundMaxRequestTimeoutMs: optionalPositiveInt("PACTLY_OUTBOUND_MAX_TIMEOUT_MS", 60_000),
    outboundMaxResponseBytes: optionalPositiveInt("PACTLY_OUTBOUND_MAX_RESPONSE_BYTES", 2_000_000),
    outboundMaxRedirects: optionalPositiveInt("PACTLY_OUTBOUND_MAX_REDIRECTS", 5),
    outboundAllowInsecureHttp: optionalBoolean("PACTLY_OUTBOUND_ALLOW_INSECURE_HTTP", false),
    outboundAllowPrivateHosts: optionalBoolean("PACTLY_OUTBOUND_ALLOW_PRIVATE_HOSTS", false),
    metricsToken: optional("PACTLY_METRICS_TOKEN", ""),
    metricsAllowlist: optionalList("PACTLY_METRICS_ALLOWLIST", ""),
    notificationWebhookUrl: optional("PACTLY_NOTIFICATION_WEBHOOK_URL", ""),
    notificationWebhookSecret: optional("PACTLY_NOTIFICATION_WEBHOOK_SECRET", ""),
    notificationMaxAttempts: optionalPositiveInt("PACTLY_NOTIFICATION_MAX_ATTEMPTS", 5),
    notificationBackoffMs: optionalPositiveInt("PACTLY_NOTIFICATION_BACKOFF_MS", 60_000),
    escrowProvider: optional("ESCROW_PROVIDER", "trustless-work"),
    escrowOpsSecret: optional("ESCROW_OPS_SECRET", ""),
    ttlMarginLedgers: optionalPositiveInt("ESCROW_TTL_MARGIN_LEDGERS", 17_280),
    ttlBatchSize: optionalPositiveInt("ESCROW_TTL_BATCH_SIZE", 50),
    ttlTickCeiling: optionalPositiveInt("ESCROW_TTL_TICK_CEILING", 400),
    trustlessWorkTimeoutMs: optionalPositiveInt("TRUSTLESS_WORK_TIMEOUT_MS", 10_000),
    trustlessWorkReadRetries: optionalPositiveInt("TRUSTLESS_WORK_READ_RETRIES", 2),
    trustlessWorkBreakerThreshold: optionalPositiveInt("TRUSTLESS_WORK_BREAKER_THRESHOLD", 5),
    trustlessWorkBreakerOpenMs: optionalPositiveInt("TRUSTLESS_WORK_BREAKER_OPEN_MS", 30_000),
    trustlessWorkReconcileMinIntervalMs: optionalPositiveInt("TRUSTLESS_WORK_RECONCILE_MIN_INTERVAL_MS", 15_000),
    trustlessWorkListMaxPages: optionalPositiveInt("TRUSTLESS_WORK_LIST_MAX_PAGES", 10),
    backupDir: optionalPath("PACTLY_BACKUP_DIR"),
    backupIntervalMinutes: optionalPositiveInt("PACTLY_BACKUP_INTERVAL_MINUTES", 60),
    backupKeep: optionalPositiveInt("PACTLY_BACKUP_KEEP", 24),
    integrityCheckIntervalMinutes: optionalPositiveInt("PACTLY_INTEGRITY_CHECK_INTERVAL_MINUTES", 360),
    sqliteBusyTimeoutMs: optionalPositiveInt("PACTLY_SQLITE_BUSY_TIMEOUT_MS", 5_000),
    pactlySessionIdleSeconds: optionalPositiveInt("PACTLY_SESSION_IDLE_SECONDS", 30 * 24 * 60 * 60),
    emailTransport: optional("EMAIL_TRANSPORT", "log"),
    emailFrom: optional("EMAIL_FROM", "notifications@pactly.test"),
    emailPublicBaseUrl: optional("EMAIL_PUBLIC_BASE_URL", "http://localhost:5173"),
    emailWebhookUrl: optional("EMAIL_WEBHOOK_URL", ""),
    emailWebhookSecret: optional("EMAIL_WEBHOOK_SECRET", ""),
  };
}

/** Refuse to start half-configured: name the offending variable and exit. */
function loadConfigOrExit(): Config {
  try {
    return loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`[config] ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
}

export const config: Config = loadConfigOrExit();
