/**
 * Issue #279: structured logging -- one JSON object per line with level,
 * time, message and fields. `PACTLY_LOG_FORMAT=pretty` renders a readable
 * line for local development; `PACTLY_LOG_LEVEL` filters by level.
 *
 * Every value written is passed through {@link redactValue}, which shortens
 * wallet addresses and removes secrets, tokens, XDR strings and email
 * addresses. Tests live in `backend/test/observability.test.ts`.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogFields {
  [key: string]: unknown;
}

export interface RequestLogContext {
  requestId?: string;
  fields?: LogFields;
}

export const requestLogStorage = new AsyncLocalStorage<RequestLogContext>();

const SECRET_KEY_PATTERN = /(secret|token|password|authorization|api[-_]?key|xdr|encrypted|private)/i;
const WALLET_PATTERN = /\bG[A-Z2-7]{45,63}\b/g;
const CONTRACT_PATTERN = /\bC[A-Z2-7]{45,63}\b/g;
const SECRET_SEED_PATTERN = /\bS[A-Z2-7]{55}\b/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\b/g;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Base64 XDR envelopes are long, mostly base64 strings.
const XDR_LIKE_PATTERN = /[A-Za-z0-9+/=]{60,}/g;

export function shortenWallet(value: string): string {
  if (value.length <= 10) return value;
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

/** The redaction list (#279): wallet addresses are shortened, and tokens,
 * XDR strings, secrets and email addresses are never emitted. */
export function redactString(value: string): string {
  return value
    .replace(JWT_PATTERN, "[REDACTED_TOKEN]")
    .replace(SECRET_SEED_PATTERN, "[REDACTED_SECRET]")
    .replace(WALLET_PATTERN, (match) => shortenWallet(match))
    .replace(CONTRACT_PATTERN, (match) => shortenWallet(match))
    .replace(EMAIL_PATTERN, "[REDACTED_EMAIL]")
    .replace(XDR_LIKE_PATTERN, "[REDACTED_XDR]");
}

export function redactValue(value: unknown, key = ""): unknown {
  if (SECRET_KEY_PATTERN.test(key)) {
    return "[REDACTED]";
  }
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return redactString(value.stack ?? value.message);
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      out[childKey] = redactValue(childValue, childKey);
    }
    return out;
  }
  return redactString(String(value));
}

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  format?: "json" | "pretty";
  write?: (line: string) => void;
}

function envLevel(): LogLevel {
  const raw = (process.env.PACTLY_LOG_LEVEL ?? "info").toLowerCase();
  return raw === "debug" || raw === "info" || raw === "warn" || raw === "error" ? raw : "info";
}

function envFormat(): "json" | "pretty" {
  return (process.env.PACTLY_LOG_FORMAT ?? "").toLowerCase() === "pretty" ? "pretty" : "json";
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? envLevel();
  const format = options.format ?? envFormat();
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));

  function emit(entryLevel: LogLevel, message: string, fields: LogFields = {}, parentFields: LogFields = {}): void {
    if (LEVEL_RANK[entryLevel] < LEVEL_RANK[level]) return;
    const context = requestLogStorage.getStore();
    const merged: LogFields = { ...parentFields, ...context?.fields, ...fields };
    if (context?.requestId && merged.requestId === undefined) merged.requestId = context.requestId;
    const redactedMessage = redactString(message);
    const redactedFields = redactValue(merged) as LogFields;
    const time = new Date().toISOString();
    if (format === "pretty") {
      const extras = Object.keys(redactedFields).length > 0 ? ` ${JSON.stringify(redactedFields)}` : "";
      write(`${time} ${entryLevel.toUpperCase()} ${redactedMessage}${extras}`);
      return;
    }
    const line = JSON.stringify({ level: entryLevel, time, message: redactedMessage, ...redactedFields });
    write(line);
  }

  const logger: Logger = {
    debug: (message, fields) => emit("debug", message, fields),
    info: (message, fields) => emit("info", message, fields),
    warn: (message, fields) => emit("warn", message, fields),
    error: (message, fields) => emit("error", message, fields),
    child: (baseFields) => ({
      debug: (message, fields) => emit("debug", message, fields, baseFields),
      info: (message, fields) => emit("info", message, fields, baseFields),
      warn: (message, fields) => emit("warn", message, fields, baseFields),
      error: (message, fields) => emit("error", message, fields, baseFields),
      child: (more) => logger.child({ ...baseFields, ...more }),
    }),
  };
  return logger;
}

export const logger: Logger = createLogger();

/** Default log callback shape the existing backend code passes around
 * (`(message: string) => void`). Keeps the injected-log seams intact while
 * the default now writes structured JSON lines instead of bare text. */
export function defaultLog(message: string): void {
  logger.warn(message);
}
