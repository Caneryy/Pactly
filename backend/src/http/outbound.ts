/**
 * The single outbound HTTP client for the backend.
 *
 * Every request to a partner or Stellar service goes through `outboundFetch`,
 * so the rules for what a target may be and how large/slow a response may be
 * live in one reviewed place instead of in each anchor/escrow module.
 *
 * Rules enforced here:
 * - `https:` only in production; plain `http:` and loopback hosts require the
 *   explicit development setting `PACTLY_OUTBOUND_ALLOW_INSECURE_HTTP`;
 * - private/reserved-range hosts require `PACTLY_OUTBOUND_ALLOW_PRIVATE_HOSTS`
 *   (off by default, development only);
 * - redirects are followed manually with a small limit, and every hop goes
 *   through the same scheme and host checks;
 * - the response body is read through a cap enforced while streaming, so a
 *   missing or dishonest `Content-Length` cannot bypass it;
 * - timeouts and size failures throw one typed `OutboundHttpError` that names
 *   the target host and reason, never the request body or headers.
 *
 * What is checked by name and what by address:
 * - `localhost` and `*.localhost` are refused as loopback by name.
 * - IPv4 and IPv6 literals are parsed and checked by address range.
 * - Any other hostname is resolved with `dns.lookup({ all: true })` and every
 *   resolved address is checked by range before the request is sent. DNS
 *   rebinding between that lookup and the connection remains the resolver's
 *   responsibility; this module does not pin the resolved address.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { config } from "../config.js";

export type OutboundFailureReason =
  | "timeout"
  | "response_too_large"
  | "insecure_scheme"
  | "blocked_host"
  | "too_many_redirects"
  | "invalid_redirect"
  | "invalid_url"
  | "network_error";

/** One typed error for every outbound failure. It records only the target
 * host and the reason, never the request body or headers. */
export class OutboundHttpError extends Error {
  readonly host: string;
  readonly reason: OutboundFailureReason;

  constructor(host: string, reason: OutboundFailureReason) {
    super(`Outbound request to ${host} failed: ${reason}`);
    this.name = "OutboundHttpError";
    this.host = host;
    this.reason = reason;
  }
}

export interface OutboundRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface OutboundFetchOptions {
  /** Per-call timeout in milliseconds; clamped to the configured maximum. */
  timeoutMs?: number;
  /** Response body cap in bytes; defaults to `config.outboundMaxResponseBytes`. */
  maxResponseBytes?: number;
  maxRedirects?: number;
  /** Development override: accepts plain `http:` and loopback hosts. */
  allowInsecureHttp?: boolean;
  /** Development override: accepts private/reserved-range hosts. */
  allowPrivateHosts?: boolean;
}

interface OutboundPolicy {
  timeoutMs: number;
  maxResponseBytes: number;
  maxRedirects: number;
  allowInsecureHttp: boolean;
  allowPrivateHosts: boolean;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = new Set(["authorization", "cookie", "proxy-authorization", "x-api-key"]);

function resolvePolicy(options: OutboundFetchOptions): OutboundPolicy {
  const defaultTimeout = config.outboundRequestTimeoutMs;
  const maxTimeout = config.outboundMaxRequestTimeoutMs;
  const requested = options.timeoutMs ?? defaultTimeout;
  const timeoutMs = Math.max(1, Math.min(Math.floor(requested), maxTimeout));
  return {
    timeoutMs,
    maxResponseBytes: options.maxResponseBytes ?? config.outboundMaxResponseBytes,
    maxRedirects: options.maxRedirects ?? config.outboundMaxRedirects,
    allowInsecureHttp: options.allowInsecureHttp ?? config.outboundAllowInsecureHttp,
    allowPrivateHosts: options.allowPrivateHosts ?? config.outboundAllowPrivateHosts,
  };
}

type HostKind = "loopback" | "private" | "public";

function ipv4Kind(octets: [number, number, number, number]): HostKind {
  const [a, b] = octets;
  if (a === 127) return "loopback";
  if (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  ) {
    return "private";
  }
  return "public";
}

function parseIpv4(address: string): [number, number, number, number] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const numbers = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (numbers.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return undefined;
  return numbers as [number, number, number, number];
}

function parseIpv6(address: string): number[] | undefined {
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  const halves = text.split("::");
  if (halves.length > 2) return undefined;

  const expandHalf = (half: string | undefined): number[] | undefined => {
    if (!half) return [];
    const result: number[] = [];
    for (const segment of half.split(":")) {
      if (segment.includes(".")) {
        const octets = parseIpv4(segment);
        if (!octets) return undefined;
        result.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(segment)) return undefined;
        result.push(parseInt(segment, 16));
      }
    }
    return result;
  };

  const head = expandHalf(halves[0]);
  const tail = halves.length === 2 ? expandHalf(halves[1]) : [];
  if (!head || !tail) return undefined;
  if (halves.length === 1) {
    return head.length === 8 ? head : undefined;
  }
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return undefined;
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
}

function ipv6Kind(hextets: number[]): HostKind {
  const allZero = hextets.every((value) => value === 0);
  if (allZero) return "private";
  const isLoopback = hextets.slice(0, 7).every((value) => value === 0) && hextets[7] === 1;
  if (isLoopback) return "loopback";
  // IPv4-mapped addresses (::ffff:a.b.c.d) are classified as the IPv4 address.
  if (
    hextets.slice(0, 5).every((value) => value === 0) &&
    hextets[5] === 0xffff
  ) {
    const high = hextets[6] ?? 0;
    const low = hextets[7] ?? 0;
    return ipv4Kind([(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff]);
  }
  const first = hextets[0] ?? 0;
  if ((first & 0xfe00) === 0xfc00) return "private"; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return "private"; // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return "private"; // multicast
  return "public";
}

function classifyHostname(hostname: string): { kind: HostKind; ipLiteral: boolean } {
  const raw = hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (isIP(raw) === 4) {
    const octets = parseIpv4(raw);
    return { kind: octets ? ipv4Kind(octets) : "private", ipLiteral: true };
  }
  if (isIP(raw) === 6) {
    const hextets = parseIpv6(raw);
    return { kind: hextets ? ipv6Kind(hextets) : "private", ipLiteral: true };
  }
  if (raw === "localhost" || raw.endsWith(".localhost")) {
    return { kind: "loopback", ipLiteral: false };
  }
  if (raw.endsWith(".local")) {
    return { kind: "private", ipLiteral: false };
  }
  return { kind: "public", ipLiteral: false };
}

function addressKind(address: string, family: number): HostKind {
  if (family === 4) {
    const octets = parseIpv4(address);
    return octets ? ipv4Kind(octets) : "private";
  }
  const hextets = parseIpv6(address);
  return hextets ? ipv6Kind(hextets) : "private";
}

async function assertTargetAllowed(url: URL, policy: OutboundPolicy): Promise<void> {
  const host = url.host || url.hostname || "(empty host)";
  const protocol = url.protocol;
  if (protocol === "http:") {
    if (!policy.allowInsecureHttp) {
      throw new OutboundHttpError(host, "insecure_scheme");
    }
  } else if (protocol !== "https:") {
    throw new OutboundHttpError(host, "insecure_scheme");
  }

  const classified = classifyHostname(url.hostname);
  if (classified.kind === "loopback" && !policy.allowInsecureHttp) {
    throw new OutboundHttpError(host, "blocked_host");
  }
  if (classified.kind === "private" && !policy.allowPrivateHosts) {
    throw new OutboundHttpError(host, "blocked_host");
  }
  if (classified.ipLiteral || classified.kind !== "public" || url.hostname.toLowerCase() === "localhost") {
    return;
  }

  // A public-looking hostname may still resolve to a private or loopback
  // address. Check every resolved address before connecting.
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(url.hostname, { all: true, verbatim: true });
  } catch {
    throw new OutboundHttpError(host, "network_error");
  }
  for (const entry of addresses) {
    const kind = addressKind(entry.address, entry.family);
    if (kind === "loopback" && !policy.allowInsecureHttp) {
      throw new OutboundHttpError(host, "blocked_host");
    }
    if (kind === "private" && !policy.allowPrivateHosts) {
      throw new OutboundHttpError(host, "blocked_host");
    }
  }
}

function failure(error: unknown, host: string, timedOut: boolean): OutboundHttpError {
  if (error instanceof OutboundHttpError) return error;
  if (timedOut) return new OutboundHttpError(host, "timeout");
  return new OutboundHttpError(host, "network_error");
}

async function readCappedResponse(
  response: Response,
  url: URL,
  policy: OutboundPolicy,
  timedOut: () => boolean,
): Promise<Response> {
  const host = url.host || url.hostname || "(empty host)";
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader);
    if (Number.isFinite(declared) && declared > policy.maxResponseBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new OutboundHttpError(host, "response_too_large");
    }
  }

  if (response.status === 204 || response.status === 304 || !response.body) {
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > policy.maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw new OutboundHttpError(host, "response_too_large");
      }
      chunks.push(value);
    }
  } catch (error) {
    throw failure(error, host, timedOut());
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Response(total === 0 ? null : body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Fetches `input` under the shared outbound rules. A per-call `options.timeoutMs`
 * replaces the configured default but is always clamped to the configured
 * maximum; the timeout covers redirects and reading the response body too.
 */
export async function outboundFetch(
  input: string | URL,
  init: OutboundRequestInit = {},
  options: OutboundFetchOptions = {},
): Promise<Response> {
  const policy = resolvePolicy(options);
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input.toString()) : new URL(input);
  } catch {
    throw new OutboundHttpError("(invalid url)", "invalid_url");
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, policy.timeoutMs);
  const onCallerAbort = () => controller.abort();
  if (init.signal) {
    if (init.signal.aborted) controller.abort();
    else init.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  try {
    await assertTargetAllowed(url, policy);

    let method = (init.method ?? "GET").toUpperCase();
    let headers: Record<string, string> = { ...(init.headers ?? {}) };
    let body: string | undefined = init.body;
    let redirects = 0;

    while (true) {
      let response: Response;
      try {
        response = await fetch(url.toString(), {
          method,
          headers,
          body,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (error) {
        throw failure(error, url.host || url.hostname || "(empty host)", timedOut);
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        if (location !== null) {
          await response.body?.cancel().catch(() => undefined);
          redirects += 1;
          if (redirects > policy.maxRedirects) {
            throw new OutboundHttpError(url.host || url.hostname, "too_many_redirects");
          }
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, url);
          } catch {
            throw new OutboundHttpError(url.host || url.hostname, "invalid_redirect");
          }
          await assertTargetAllowed(nextUrl, policy);

          if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) && method === "POST")
          ) {
            method = "GET";
            body = undefined;
            headers = Object.fromEntries(
              Object.entries(headers).filter(([name]) => name.toLowerCase() !== "content-type"),
            );
          }
          if (nextUrl.origin !== url.origin) {
            headers = Object.fromEntries(
              Object.entries(headers).filter(([name]) => !SENSITIVE_HEADERS.has(name.toLowerCase())),
            );
          }
          url = nextUrl;
          continue;
        }
      }

      return await readCappedResponse(response, url, policy, () => timedOut);
    }
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onCallerAbort);
  }
}

/** A `typeof fetch`-compatible wrapper for libraries that accept a fetch
 * implementation (the Trustless Work client), using the configured maximum
 * timeout as the per-call timeout unless a caller supplies one. */
export function outboundFetchForLibrary(timeoutMs: number): typeof globalThis.fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    outboundFetch(
      input instanceof Request ? input.url : input,
      {
        method: init?.method,
        headers: init?.headers as Record<string, string> | undefined,
        body: typeof init?.body === "string" ? init.body : undefined,
        signal: init?.signal ?? undefined,
      },
      { timeoutMs },
    )) as typeof globalThis.fetch;
}
