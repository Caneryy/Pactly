/**
 * Turkish-aware search normalisation (issue #363).
 *
 * Stored search fields and incoming queries are normalised through the same
 * function so "Kuaför" matches "kuafor", "İstanbul" matches "istanbul" and
 * "ışık" matches "isik". Case folding uses Turkish rules first (so `I` and
 * `İ` behave as Turkish speakers expect), then diacritics are folded to
 * ASCII and punctuation becomes token-separating whitespace.
 */
export function normalizeSearchText(input: string): string {
  const lower = input.toLocaleLowerCase("tr-TR");
  const folded = lower
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ö/g, "o")
    .replace(/ş/g, "s")
    .replace(/ü/g, "u")
    .toLowerCase();
  return folded
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** Splits normalised text into searchable tokens. */
export function tokenizeSearchText(input: string): string[] {
  const normalized = normalizeSearchText(input);
  return normalized.length === 0 ? [] : normalized.split(" ");
}

/** Builds a safe FTS5 MATCH expression: every token is quoted (so FTS
 * operators like OR/AND/NOT/NEAR/* cannot be injected by the caller) and
 * suffixed with `*` for prefix matching. */
export function buildFtsMatchQuery(rawQuery: string): string {
  return tokenizeSearchText(rawQuery)
    .map((token) => `"${token.replace(/"/g, "\"\"")}"*`)
    .join(" ");
}

export interface RelevanceFields {
  displayName: string;
  title: string;
}

/** Relevance rank for a query, exact display name first, then prefix name,
 * exact title, prefix title, then everything else. Lower sorts first. */
export function providerRelevanceRank(fields: RelevanceFields, rawQuery: string): number {
  const query = normalizeSearchText(rawQuery);
  const name = normalizeSearchText(fields.displayName);
  const title = normalizeSearchText(fields.title);
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (title === query) return 2;
  if (title.startsWith(query)) return 3;
  return 4;
}

/** True when `text` matches `rawQuery` on the normalised string or when
 * every query token is a prefix of some token in the text. Used by
 * suggestions so "hair" matches "Haircut" and "kuafor" matches "Kuaför". */
export function matchesSearchPrefix(text: string, rawQuery: string): boolean {
  const query = normalizeSearchText(rawQuery);
  if (query.length === 0) return false;
  const normalizedText = normalizeSearchText(text);
  if (normalizedText.includes(query)) return true;
  const textTokens = normalizedText.length === 0 ? [] : normalizedText.split(" ");
  return query.split(" ").every((queryToken) => textTokens.some((token) => token.startsWith(queryToken)));
}
