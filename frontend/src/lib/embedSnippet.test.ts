import assert from "node:assert/strict";
import { test } from "node:test";

import { embedSnippet, originProblem } from "./embedSnippet.js";

test("the snippet frames the shop's embed page and resizes only on Pactly's own messages", () => {
  const snippet = embedSnippet("https://pactly.example", "shop-1", "Marmara Hair");
  assert.ok(snippet.includes('src="https://pactly.example/embed/shop-1"'));
  assert.ok(snippet.includes('title="Book with Marmara Hair on Pactly"'));
  assert.ok(snippet.includes('e.origin!=="https://pactly.example"'));
  assert.ok(snippet.includes('d.source!=="pactly-embed"'));
});

test("a hostile shop name cannot break out of the title attribute", () => {
  const snippet = embedSnippet("https://pactly.example", "s", '"><script>alert(1)</script>');
  assert.ok(!snippet.includes('"><script>alert(1)'));
  assert.ok(snippet.includes("&quot;&gt;&lt;script&gt;"));
});

test("originProblem names what is wrong and accepts exact origins", () => {
  assert.equal(originProblem("https://shop.example", false), undefined);
  assert.equal(originProblem("https://shop.example:8443", false), undefined);
  assert.match(originProblem("", false) ?? "", /Enter/);
  assert.match(originProblem("https://*.shop.example", false) ?? "", /Wildcards/);
  assert.match(originProblem("http://shop.example", false) ?? "", /https/);
  assert.match(originProblem("https://shop.example/page", false) ?? "", /no path/);
  assert.equal(originProblem("http://localhost:5173", true), undefined);
  assert.match(originProblem("http://localhost:5173", false) ?? "", /https/);
});
