import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { EmbedSettingsView } from "../src/components/EmbedSettings.js";

const base = { providerId: "shop-1", shopName: "Marmara", siteOrigin: "https://pactly.example", onAdd() {}, onRemove() {} };

test("a shop with no addresses is told the widget will not show, and gets no preview", () => {
  const html = renderToStaticMarkup(createElement(EmbedSettingsView, { ...base, origins: [] }));
  assert.ok(html.includes("will not display anywhere"));
  assert.ok(!html.includes("Widget preview"));
  assert.ok(html.includes("https://pactly.example/embed/shop-1"));
});

test("listed addresses appear with a remove button, and the preview appears", () => {
  const html = renderToStaticMarkup(createElement(EmbedSettingsView, { ...base, origins: ["https://shop.example"] }));
  assert.ok(html.includes("https://shop.example"));
  assert.ok(html.includes("Remove"));
  assert.ok(html.includes("Widget preview"));
});

test("a server error is shown", () => {
  const html = renderToStaticMarkup(createElement(EmbedSettingsView, { ...base, origins: [], error: "Only https addresses are allowed." }));
  assert.ok(html.includes("Only https addresses are allowed."));
});
