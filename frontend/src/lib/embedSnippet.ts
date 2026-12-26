/** Issue #360: the copy-paste snippet and the quick origin check in the panel. */
function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function embedSnippet(siteOrigin: string, providerId: string, shopName: string): string {
  const src = `${siteOrigin}/embed/${encodeURIComponent(providerId)}`;
  const title = escapeAttribute(`Book with ${shopName} on Pactly`);
  return [
    `<iframe id="pactly-embed" src="${escapeAttribute(src)}" title="${title}" width="100%" height="420" style="border:0;max-width:640px" loading="lazy"></iframe>`,
    `<script>window.addEventListener("message",function(e){var d=e.data;if(e.origin!==${JSON.stringify(siteOrigin).replace(/</g, "\\u003c")}||!d||d.source!=="pactly-embed"||d.type!=="height")return;document.getElementById("pactly-embed").style.height=d.height+"px"})</script>`,
  ].join("\n");
}

/** Mirrors the server's rule so the form can say what is wrong at once; the
 * server is the authority. */
export function originProblem(input: string, allowLocalHttp: boolean): string | undefined {
  const text = input.trim();
  if (text === "") return "Enter the site's address, for example https://example.com.";
  if (text.includes("*")) return "Wildcards are not allowed. List each site's exact address.";
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "That is not a valid address. Use the form https://example.com.";
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowLocalHttp && local)) return "Only https addresses are allowed.";
  if (url.origin !== text.toLowerCase() && url.origin !== text) return "Give only the scheme and host, with no path, for example https://example.com.";
  return undefined;
}
