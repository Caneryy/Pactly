/**
 * Typed fetch client for `/api/*` (proxied to the backend by
 * `vite.config.ts`, prefix stripped, so the browser never hits CORS). The
 * one place a non-2xx response is turned into a typed {@link ApiError}
 * carrying the backend's own `{code, message, details?}` envelope (AD-11)
 * -- every screen catches this shape, never a raw `Response`.
 */
import { renewSession, tokenForRequest } from "../lib/pactlySession";

export interface ApiErrorEnvelope {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  /** The full response body, including non-error envelopes such as
   * `{ needsIdentity, fields, existing }` returned with 409. */
  readonly body: Record<string, unknown>;

  constructor(envelope: ApiErrorEnvelope, status: number) {
    const body = envelope as unknown as Record<string, unknown>;
    const message = typeof envelope.message === "string" ? envelope.message : "The request could not be completed.";
    super(message);
    this.name = "ApiError";
    this.code = typeof envelope.code === "string" ? envelope.code : "unknown_error";
    this.status = status;
    this.details = envelope.details;
    this.body = body;
  }
}

function authHeaders(token?: string): HeadersInit | undefined {
  return token ? { authorization: `Bearer ${token}` } : undefined;
}

/** Issue #13: the short-lived passkey assertion a money-action route
 * requires alongside the normal session token. */
function assertionHeaders(assertionToken?: string): HeadersInit | undefined {
  return assertionToken ? { "x-pactly-assertion": assertionToken } : undefined;
}

/** Issue #271: the session provider registers one expiry handler. When a
 * request answers `401 session_expired` (and silent renewal in
 * `fetchWithRenewal` could not recover it), the handler moves the session
 * to expired, prompts once for passkey re-confirmation, and the failed
 * request is retried once with the fresh token. */
export type SessionExpiryHandler = () => Promise<string | undefined>;
let sessionExpiryHandler: SessionExpiryHandler | undefined;
export function registerSessionExpiryHandler(handler: SessionExpiryHandler | undefined): void {
  sessionExpiryHandler = handler;
}
export function isSessionExpiredError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401 && error.code === "session_expired";
}

async function requestOnce<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetchWithRenewal(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) },
  });

  if (!response.ok) {
    const envelope = await response
      .json()
      .catch(() => ({ code: "unknown_error", message: "Connection dropped. Please try again." }));
    throw new ApiError(envelope as ApiErrorEnvelope, response.status);
  }

  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

async function request<T>(
  path: string,
  makeInit: (token?: string) => RequestInit,
  token?: string,
): Promise<T> {
  try {
    return await requestOnce<T>(path, makeInit(token));
  } catch (error) {
    if (!token || !isSessionExpiredError(error) || !sessionExpiryHandler) throw error;
    const freshToken = await sessionExpiryHandler();
    if (!freshToken || freshToken === token) throw error;
    return requestOnce<T>(path, makeInit(freshToken));
  }
}

async function fetchWithRenewal(path: string, init: RequestInit): Promise<Response> {
  // A plain record, not `Headers`: header names keep the case they were
  // given in (`Idempotency-Key`), as callers and tests read them.
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  const authKey = Object.keys(headers).find((name) => name.toLowerCase() === "authorization") ?? "authorization";
  const original = headers[authKey]?.replace(/^Bearer\s+/i, "");
  let token = await tokenForRequest(original);
  const send = async (): Promise<Response> => {
    if (token) headers[authKey] = `Bearer ${token}`;
    try {
      return await fetch(`/api${path}`, { ...init, headers });
    } catch {
      throw new ApiError({ code: "NETWORK", message: "Connection dropped. Please try again." }, 0);
    }
  };
  let response = await send();
  if (response.status === 401 && token && path !== "/auth/renew") {
    const body = await response.clone().json().catch(() => undefined) as ApiErrorEnvelope | undefined;
    if (body?.code === "session_expired") {
      const renewed = await renewSession(token).catch(() => undefined);
      if (renewed) {
        token = renewed.token;
        response = await send();
      }
    }
  }
  return response;
}

export interface ApiRequestOptions {
  /** A fresh passkey-confirmation token (`/auth/assertion/verify`) for a
   * money action build route. */
  assertionToken?: string;
  /** Reuse this key when an action is explicitly retried. */
  idempotencyKey?: string;
}

const MONEY_POST_PATH = /^(?:\/bookings\/[^/]+\/(?:reschedule|lock|fund|submit|release|dispute|balance\/(?:pay|submit|swap(?:\/submit)?))|\/me\/provider\/cash-out(?:\/(?:identity|[^/]+\/submit))?|\/admin\/bookings\/[^/]+\/resolve)$/;
const retryKeys = new Map<string, string>();

export function apiGet<T>(path: string, token?: string): Promise<T> {
  return request<T>(path, (t) => ({ headers: authHeaders(t) }), token);
}

export function apiPost<T>(path: string, body: unknown, token?: string, options: ApiRequestOptions = {}): Promise<T> {
  const serializedBody = JSON.stringify(body);
  const action = MONEY_POST_PATH.test(path) ? `${path}\n${serializedBody}` : undefined;
  const idempotencyKey = action ? (options.idempotencyKey ?? retryKeys.get(action) ?? crypto.randomUUID()) : undefined;
  if (action && idempotencyKey) retryKeys.set(action, idempotencyKey);
  const pending = request<T>(
    path,
    (t) => ({
      method: "POST",
      headers: { ...authHeaders(t), ...assertionHeaders(options.assertionToken), ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) },
      body: serializedBody,
    }),
    token,
  );
  if (!action) return pending;
  const clearKey = () => { if (retryKeys.get(action) === idempotencyKey) retryKeys.delete(action); };
  return pending.then(
    (value) => { clearKey(); return value; },
    (error: unknown) => {
      if (!(error instanceof ApiError && (error.code === "NETWORK" || error.code === "IDEMPOTENCY_IN_PROGRESS"))) clearKey();
      throw error;
    },
  );
}

/** Issue #258: an identity step that needs fields answers 409 with
 * `{ needsIdentity: true, fields, existing }`. Treat that expected state
 * as a normal result instead of an error so the caller can render the
 * generated form; every other non-2xx still throws ApiError. */
export async function apiPostNeedsIdentity<T>(path: string, body: unknown, token?: string): Promise<T> {
  try {
    return await apiPost<T>(path, body, token);
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && error.body.needsIdentity === true) {
      return error.body as unknown as T;
    }
    throw error;
  }
}

export function apiPut<T>(path: string, body: unknown, token?: string): Promise<T> {
  return request<T>(path, (t) => ({ method: "PUT", headers: authHeaders(t), body: JSON.stringify(body) }), token);
}

export function apiPatch<T>(path: string, body: unknown, token?: string): Promise<T> {
  return request<T>(path, (t) => ({ method: "PATCH", headers: authHeaders(t), body: JSON.stringify(body) }), token);
}

export function apiDelete<T>(path: string, token?: string): Promise<T> {
  return request<T>(path, (t) => ({ method: "DELETE", headers: authHeaders(t) }), token);
}

/** A binary export (e.g. the provider's bookings CSV). Same auth and typed
 * error envelope as the JSON helpers, but hands back the raw blob instead
 * of trying to parse it; the filename comes from the response headers when
 * the server supplies one. */
export async function apiDownload(
  path: string,
  token?: string,
): Promise<{ blob: Blob; filename?: string }> {
  const response = await fetchWithRenewal(path, { headers: authHeaders(token) });
  if (!response.ok) {
    const envelope = await response
      .json()
      .catch(() => ({ code: "unknown_error", message: "Connection dropped. Please try again." }));
    throw new ApiError(envelope as ApiErrorEnvelope, response.status);
  }
  const filename = response.headers.get("content-disposition")?.match(/filename="?([^";]+)"?/i)?.[1];
  return { blob: await response.blob(), filename };
}
