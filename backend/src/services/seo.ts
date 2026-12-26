/**
 * Issue #361: link previews and a sitemap for shop pages.
 *
 * `vercel.json` rewrites `/providers/:id`, `/sitemap.xml` and `/robots.txt`
 * here. The page itself stays the built single-page app: this only inserts a
 * title, description, canonical URL and Open Graph / Twitter tags into its
 * `index.html`, from what the public profile already shows. Every inserted
 * value is escaped for an HTML attribute or text node; an unknown, unapproved,
 * suspended or hidden shop gets the generic tags and no shop data at all.
 */
import { listCategories } from "../db/categories.js";
import type { Db } from "../db/client.js";
import { getProviderProfileById, listApprovedProviderProfilesForDiscover } from "../db/providerProfiles.js";
import type { ProviderProfileRow } from "../db/providerProfiles.js";

export const SEO_CACHE_TTL_MS = 60_000;
const SITE_NAME = "Pactly";
const GENERIC_TITLE = "Pactly";
const GENERIC_DESCRIPTION =
  "Book a session with a deposit held in escrow until the appointment is done. Pactly is a trust-backed booking marketplace.";
const MAX_DESCRIPTION = 200;

/** Shops that ship a photo in `frontend/public/providers/` (mirrors
 * `frontend/src/lib/providerPhotos.ts`; a test keeps the two in step). */
export const SEO_PHOTO_IDS: ReadonlySet<string> = new Set([
  "demo-marmara-hair-clinic",
  "demo-elif-aydin",
  "demo-northside-barber",
  "demo-atelier-lale",
  "demo-kaan-demir",
  "demo-mehmet-can-yilmaz",
  "demo-zeynep-aksoy",
]);

/** Escapes text for an HTML text node or a double- or single-quoted attribute. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeXml(value: string): string {
  return escapeHtml(value);
}

function truncate(value: string, max: number): string {
  const chars = Array.from(value.replace(/\s+/g, " ").trim());
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

export interface PageMeta {
  title: string;
  description: string;
  canonicalUrl: string;
  imageUrl?: string;
  /** `website` for the generic card, `profile` for a shop. */
  type: "website" | "profile";
  noindex?: boolean;
}

export function genericMeta(origin: string, path = "/"): PageMeta {
  return { title: GENERIC_TITLE, description: GENERIC_DESCRIPTION, canonicalUrl: `${origin}${path}`, type: "website" };
}

/** The shop's own card: name and title, category, price, location. */
export function providerMeta(
  profile: Pick<ProviderProfileRow, "id" | "displayName" | "title" | "location" | "priceAmount">,
  categoryName: string,
  origin: string,
): PageMeta {
  const price = formatUsdc(profile.priceAmount);
  const parts = [
    profile.title ? `${profile.title}` : "",
    categoryName,
    profile.location,
    price ? `from ${price} USDC` : "",
  ].filter((part) => part.trim().length > 0);
  return {
    title: truncate(`${profile.displayName} · ${SITE_NAME}`, 70),
    description: truncate(`${parts.join(" · ")}. Deposit held in escrow until the appointment is done.`, MAX_DESCRIPTION),
    canonicalUrl: `${origin}/providers/${encodeURIComponent(profile.id)}`,
    imageUrl: SEO_PHOTO_IDS.has(profile.id) ? `${origin}/providers/${profile.id}.jpg` : undefined,
    type: "profile",
  };
}

/** Smallest-unit USDC (7 decimals) as "12.5"; empty when unparsable. */
function formatUsdc(amount: string): string {
  if (!/^\d+$/.test(amount)) return "";
  const padded = amount.padStart(8, "0");
  const whole = padded.slice(0, -7).replace(/^0+(?=\d)/, "");
  const fraction = padded.slice(-7).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

/** Inserts the tags into the built `index.html`. */
export function renderIndexWithMeta(indexHtml: string, meta: PageMeta): string {
  const tags = [
    `<meta name="description" content="${escapeHtml(meta.description)}" />`,
    `<link rel="canonical" href="${escapeHtml(meta.canonicalUrl)}" />`,
    `<meta property="og:site_name" content="${SITE_NAME}" />`,
    `<meta property="og:type" content="${meta.type}" />`,
    `<meta property="og:title" content="${escapeHtml(meta.title)}" />`,
    `<meta property="og:description" content="${escapeHtml(meta.description)}" />`,
    `<meta property="og:url" content="${escapeHtml(meta.canonicalUrl)}" />`,
    `<meta name="twitter:card" content="${meta.imageUrl ? "summary_large_image" : "summary"}" />`,
    `<meta name="twitter:title" content="${escapeHtml(meta.title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(meta.description)}" />`,
  ];
  if (meta.imageUrl) {
    tags.push(`<meta property="og:image" content="${escapeHtml(meta.imageUrl)}" />`);
    tags.push(`<meta name="twitter:image" content="${escapeHtml(meta.imageUrl)}" />`);
  }
  if (meta.noindex) {
    tags.push(`<meta name="robots" content="noindex, nofollow" />`);
  }
  const withTitle = /<title>[\s\S]*?<\/title>/i.test(indexHtml)
    ? indexHtml.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${escapeHtml(meta.title)}</title>`)
    : indexHtml.replace(/<\/head>/i, () => `<title>${escapeHtml(meta.title)}</title>\n</head>`);
  return withTitle.replace(/<\/head>/i, () => `    ${tags.join("\n    ")}\n  </head>`);
}

export interface SeoResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const CACHE_HEADER = "public, s-maxage=60, stale-while-revalidate=300";

interface CacheEntry<T> {
  value: T;
  expires: number;
}

/** A tiny per-instance cache so a crawler burst does not add a lookup per hit. */
export class SeoCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>();
  constructor(private readonly ttlMs: number = SEO_CACHE_TTL_MS, private readonly maxEntries = 500) {}

  async remember<T>(key: string, now: number, load: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key) as CacheEntry<T> | undefined;
    if (hit && hit.expires > now) return hit.value;
    const value = await load();
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expires: now + this.ttlMs });
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}

/** The category ids that are visible; a shop in a hidden category is reachable
 * by link but kept out of the sitemap, like discovery keeps it out of lists. */
async function visibleCategoryNames(db: Db): Promise<Map<string, string>> {
  const all = await listCategories(db);
  return new Map(all.filter((category) => category.visible).map((category) => [category.id, category.name]));
}

async function lookupProviderMeta(db: Db, id: string, origin: string): Promise<PageMeta> {
  const profile = await getProviderProfileById(db, id);
  if (!profile || !profile.isApproved || profile.suspendedAt !== null) {
    return genericMeta(origin);
  }
  const all = await listCategories(db);
  const category = all.find((entry) => entry.id === profile.categoryId);
  return providerMeta(profile, category?.name ?? "", origin);
}

/** `GET /providers/:id`'s HTML: the built page with this shop's tags. */
export async function renderProviderPage(
  db: Db,
  id: string,
  origin: string,
  indexHtml: string,
  cache: SeoCache,
  now: number = Date.now(),
): Promise<SeoResult> {
  const meta = await cache.remember(`provider:${id}`, now, () => lookupProviderMeta(db, id, origin));
  return {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": CACHE_HEADER },
    body: renderIndexWithMeta(indexHtml, meta),
  };
}

/** `/sitemap.xml`: the landing page, discovery and approved shops only. */
export async function renderSitemap(db: Db, origin: string, cache: SeoCache, now: number = Date.now()): Promise<SeoResult> {
  const body = await cache.remember("sitemap", now, async () => {
    const visible = await visibleCategoryNames(db);
    const shops = (await listApprovedProviderProfilesForDiscover(db)).filter((shop) => visible.has(shop.categoryId));
    const urls = [`${origin}/`, `${origin}/discover`, ...shops.map((shop) => `${origin}/providers/${encodeURIComponent(shop.id)}`)];
    return (
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      urls.map((url) => `  <url><loc>${escapeXml(url)}</loc></url>`).join("\n") +
      `\n</urlset>\n`
    );
  });
  return {
    status: 200,
    headers: { "content-type": "application/xml; charset=utf-8", "cache-control": CACHE_HEADER },
    body,
  };
}

/** The paths a crawler must stay out of. */
export const DISALLOWED_PATHS = ["/api/", "/book/", "/me/", "/panel/", "/admin/", "/proof/"];

export function renderRobots(origin: string): SeoResult {
  const body =
    `User-agent: *\n` +
    DISALLOWED_PATHS.map((path) => `Disallow: ${path}`).join("\n") +
    `\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`;
  return { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": CACHE_HEADER }, body };
}
