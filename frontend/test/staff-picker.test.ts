import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { StaffPicker } from "../src/components/StaffPicker";

const staff = [
  { id: "a", displayName: "Ayse", bio: "Colour specialist", slots: [] },
  { id: "b", displayName: "Burak", bio: "", slots: [] },
];

test("lists any available first, then each member, and marks the choice", () => {
  const html = renderToStaticMarkup(createElement(StaffPicker, { staff, choice: "any", onChoose: () => undefined }));
  assert.ok(html.indexOf("Any available") < html.indexOf("Ayse") && html.indexOf("Ayse") < html.indexOf("Burak"));
  assert.match(html, /aria-pressed="true"[^>]*>Any available/);
  assert.match(html, /aria-pressed="false"[^>]*>Ayse/);
});

test("shows the chosen member's bio and nothing for any available", () => {
  const chosen = renderToStaticMarkup(createElement(StaffPicker, { staff, choice: "a", onChoose: () => undefined }));
  assert.match(chosen, /Colour specialist/);
  const any = renderToStaticMarkup(createElement(StaffPicker, { staff, choice: "any", onChoose: () => undefined }));
  assert.doesNotMatch(any, /Colour specialist/);
});
