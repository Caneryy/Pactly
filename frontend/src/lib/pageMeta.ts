/**
 * Issue #361: what the document title and robots tag should be on each route
 * after client-side navigation. The server sets the same for a first load
 * (see `backend/src/services/seo.ts` and `vercel.json`), so a crawler and a
 * browser agree. Pure, so it is testable without a DOM.
 */
export interface PageMeta {
  title: string;
  /** Pages tied to a person or a booking are kept out of search. */
  noindex: boolean;
}

/** Signed-in areas and per-booking pages: never indexed. */
const PRIVATE_PREFIXES = ["/book/", "/me/", "/panel/", "/admin/", "/proof/"];

const TITLES: Array<[RegExp, string]> = [
  [/^\/$/, "Pactly"],
  [/^\/discover\/?$/, "Discover · Pactly"],
  [/^\/providers\/apply\/?$/, "Open a shop · Pactly"],
  [/^\/proof\//, "Booking proof · Pactly"],
  [/^\/book\//, "Book · Pactly"],
  [/^\/me\//, "My account · Pactly"],
  [/^\/panel\//, "Shop panel · Pactly"],
  [/^\/admin\//, "Admin · Pactly"],
];

export function pageMetaFor(pathname: string, shopName?: string): PageMeta {
  const noindex = PRIVATE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
  if (/^\/providers\/[^/]+\/?$/.test(pathname) && !pathname.startsWith("/providers/apply")) {
    return { title: shopName ? `${shopName} · Pactly` : "Pactly", noindex };
  }
  const match = TITLES.find(([pattern]) => pattern.test(pathname));
  return { title: match ? match[1] : "Pactly", noindex };
}

/** Applies the meta to the document (title and robots tag). */
export function applyPageMeta(doc: Document, meta: PageMeta): void {
  doc.title = meta.title;
  let tag = doc.head.querySelector<HTMLMetaElement>('meta[name="robots"]');
  if (meta.noindex) {
    if (!tag) {
      tag = doc.createElement("meta");
      tag.name = "robots";
      doc.head.appendChild(tag);
    }
    tag.content = "noindex, nofollow";
  } else if (tag) {
    tag.remove();
  }
}
