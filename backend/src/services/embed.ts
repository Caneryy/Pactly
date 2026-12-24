/**
 * Issue #360: the embeddable booking widget's framing rules.
 *
 * Only `/embed/:providerId` may be framed, and only by the origins the shop
 * lists in its panel (plus Pactly itself, so the panel can preview it). Every
 * other route keeps `frame-ancestors 'none'`. Nothing here changes booking
 * state: the widget only reads the public profile.
 */
import type { Db } from "../db/client.js";
import { addEmbedOrigin, listEmbedOrigins, removeEmbedOrigin } from "../db/embedOrigins.js";
import { getProviderProfileById } from "../db/providerProfiles.js";

export const MAX_EMBED_ORIGINS = 10;

export class InvalidEmbedOriginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidEmbedOriginError";
  }
}

export class TooManyEmbedOriginsError extends Error {
  constructor() {
    super(`A shop can list at most ${MAX_EMBED_ORIGINS} origins.`);
    this.name = "TooManyEmbedOriginsError";
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * An exact origin: scheme and host (and port), nothing else. No wildcards, no
 * path, query, fragment or credentials; `https` only, except `http` on a
 * local host while not in production.
 */
export function normalizeEmbedOrigin(input: unknown, allowLocalHttp: boolean = process.env.NODE_ENV !== "production"): string {
  if (typeof input !== "string" || input.trim() === "") {
    throw new InvalidEmbedOriginError("Enter the site's address, for example https://example.com.");
  }
  const text = input.trim();
  if (text.includes("*")) {
    throw new InvalidEmbedOriginError("Wildcards are not allowed. List each site's exact address.");
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new InvalidEmbedOriginError("That is not a valid address. Use the form https://example.com.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new InvalidEmbedOriginError("The address cannot contain a username or password.");
  }
  const secure = url.protocol === "https:";
  const localHttp = url.protocol === "http:" && allowLocalHttp && LOCAL_HOSTS.has(url.hostname);
  if (!secure && !localHttp) {
    throw new InvalidEmbedOriginError("Only https addresses are allowed.");
  }
  // Only plain host names and ports: the origin is written into a
  // Content-Security-Policy header, where `;` or `,` would start a new
  // directive or policy.
  if (!/^([a-z0-9-]+\.)*[a-z0-9-]+$|^\[::1\]$/.test(url.hostname) || (url.port !== "" && !/^\d+$/.test(url.port))) {
    throw new InvalidEmbedOriginError("That is not a valid address. Use the form https://example.com.");
  }
  if (url.hostname === "" || (url.origin !== text.toLowerCase() && url.origin !== text)) {
    throw new InvalidEmbedOriginError("Give only the scheme and host, with no path, for example https://example.com.");
  }
  return url.origin;
}

export interface EmbedOriginsResult {
  origins: string[];
}

export async function addShopEmbedOrigin(
  db: Db,
  providerProfileId: string,
  input: unknown,
  now: number = Math.floor(Date.now() / 1000),
): Promise<EmbedOriginsResult> {
  const origin = normalizeEmbedOrigin(input);
  const existing = await listEmbedOrigins(db, providerProfileId);
  if (!existing.includes(origin)) {
    if (existing.length >= MAX_EMBED_ORIGINS) throw new TooManyEmbedOriginsError();
    await addEmbedOrigin(db, providerProfileId, origin, now);
  }
  return { origins: await listEmbedOrigins(db, providerProfileId) };
}

export async function removeShopEmbedOrigin(db: Db, providerProfileId: string, input: unknown): Promise<EmbedOriginsResult> {
  if (typeof input === "string") await removeEmbedOrigin(db, providerProfileId, input.trim().toLowerCase());
  return { origins: await listEmbedOrigins(db, providerProfileId) };
}

/** Everything in the site's own policy except the framing rule (kept equal to
 * `vercel.json` by a test). */
export const EMBED_CSP_BASE =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://soroban-testnet.stellar.org https://tr-mock-anchor.fly.dev https://testnet.mercurydata.app; object-src 'none'; base-uri 'self'; form-action 'self'";

/** The `frame-ancestors` source list for a shop: Pactly itself plus the shop's
 * origins; `'none'` for a shop that is unknown, unapproved, suspended or has
 * listed nobody. */
export async function frameAncestorsFor(db: Db, providerId: string): Promise<string> {
  const profile = await getProviderProfileById(db, providerId);
  if (!profile || !profile.isApproved || profile.suspendedAt !== null) return "'none'";
  const origins = await listEmbedOrigins(db, profile.id);
  return origins.length === 0 ? "'none'" : ["'self'", ...origins].join(" ");
}

export function embedContentSecurityPolicy(frameAncestors: string): string {
  return `${EMBED_CSP_BASE}; frame-ancestors ${frameAncestors}`;
}

/** The static widget page with a robots tag; the widget itself is a separate
 * small entry (`frontend/embed.html`). */
export function renderEmbedHtml(embedHtml: string): string {
  const tag = '<meta name="robots" content="noindex, nofollow" />';
  return /<\/head>/i.test(embedHtml) ? embedHtml.replace(/<\/head>/i, () => `${tag}\n  </head>`) : embedHtml;
}
