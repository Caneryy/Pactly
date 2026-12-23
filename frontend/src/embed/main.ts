/**
 * Issue #360: the embeddable booking widget. A deliberately small, separate
 * entry (no React, no router, no wallet code): it reads the public profile,
 * lists the next open times, and links each to the normal booking page in a
 * new top-level tab. It holds, locks and signs nothing, uses no cookies, and
 * never listens for messages from the page that embeds it.
 */
import {
  bookingUrl,
  groupSlots,
  heightEvent,
  neutralMessage,
  parentTargetOrigin,
  providerIdFromPath,
  readyEvent,
  slotChosenEvent,
  type WidgetEvent,
  type WidgetProfile,
} from "./model";

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--muted:#5b5b5b;--line:#d9d9d9;--accent:#0b5fff;--accent-fg:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#161616;--fg:#f2f2f2;--muted:#b0b0b0;--line:#3a3a3a;--accent:#7aa7ff;--accent-fg:#101010}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.4 system-ui,sans-serif}
main{padding:12px 14px;max-width:640px}h1{font-size:17px;margin:0 0 2px}p{margin:4px 0;color:var(--muted)}
h2{font-size:13px;margin:12px 0 6px;color:var(--muted);font-weight:600}
ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:6px}
a.slot{display:inline-block;padding:7px 11px;border:1px solid var(--line);border-radius:8px;color:var(--fg);text-decoration:none}
a.slot:hover,a.slot:focus-visible{background:var(--accent);color:var(--accent-fg);border-color:var(--accent);outline:none}
footer{margin-top:14px;font-size:12px;color:var(--muted)}
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

const target = parentTargetOrigin(
  (window.location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins
    ? Array.from((window.location as Location & { ancestorOrigins: DOMStringList }).ancestorOrigins)
    : undefined,
  document.referrer,
);

function post(event: WidgetEvent): void {
  if (window.parent !== window) window.parent.postMessage(event, target);
}

async function load(providerId: string): Promise<{ profile?: WidgetProfile; notFound: boolean }> {
  try {
    const response = await fetch(`/api/providers/${encodeURIComponent(providerId)}`, { credentials: "omit" });
    if (response.status === 404) return { notFound: true };
    if (!response.ok) return { notFound: true };
    return { profile: (await response.json()) as WidgetProfile, notFound: false };
  } catch {
    return { notFound: true };
  }
}

async function main(): Promise<void> {
  const style = el("style", STYLE);
  document.head.appendChild(style);
  const root = document.getElementById("embed");
  if (!root) return;
  const providerId = providerIdFromPath(window.location.pathname);
  const wrapper = el("main");
  root.appendChild(wrapper);

  const { profile, notFound } = providerId ? await load(providerId) : { profile: undefined, notFound: true };
  const message = neutralMessage(profile, notFound);
  if (message || !profile || !providerId) {
    wrapper.appendChild(el("p", message ?? "This shop is not taking bookings through Pactly right now."));
  } else {
    wrapper.appendChild(el("h1", profile.displayName));
    wrapper.appendChild(el("p", "Pick a time. You will confirm and pay the deposit on Pactly."));
    for (const day of groupSlots(profile.slots, profile.timezone)) {
      wrapper.appendChild(el("h2", day.label));
      const list = el("ul");
      for (const slot of day.slots) {
        const item = el("li");
        const link = el("a", slot.label);
        link.className = "slot";
        link.href = bookingUrl(window.location.origin, providerId, slot.startsAt);
        link.target = "_blank";
        link.rel = "noopener";
        link.addEventListener("click", () => post(slotChosenEvent(providerId, slot.startsAt)));
        item.appendChild(link);
        list.appendChild(item);
      }
      wrapper.appendChild(list);
    }
  }
  wrapper.appendChild(el("footer", "Powered by Pactly. Deposits are held in escrow until the appointment is done."));

  post(readyEvent());
  const report = (): void => post(heightEvent(document.documentElement.scrollHeight));
  report();
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(report).observe(wrapper);
}

void main();
