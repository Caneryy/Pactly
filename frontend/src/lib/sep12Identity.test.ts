import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { Sep12Field } from "../api/types.js";
import { Sep12IdentityForm } from "./sep12Identity.js";

function render(fields: Sep12Field[], existing: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(Sep12IdentityForm, {
      fields,
      existing,
      onSave: async () => {},
    }),
  );
}

test("renders text fields with prefilled existing values and length limits", () => {
  const html = render(
    [{ id: "full_name", type: "text", description: "Full name", required: true, minLength: 2, maxLength: 40 }],
    { full_name: "Jane Doe" },
  );
  assert.ok(html.includes("Full name (required)"));
  assert.ok(html.includes('value="Jane Doe"'));
  assert.ok(html.includes('maxLength="40"') || html.includes('maxlength="40"'));
  assert.ok(html.includes('minLength="2"') || html.includes('minlength="2"'));
});

test("renders date fields and labels", () => {
  const html = render([{ id: "birth_date", type: "date", description: "Birth date", required: false }]);
  assert.ok(html.includes("Birth date"));
  assert.ok(!html.includes("Birth date (required)"));
  assert.ok(html.includes('type="date"'));
});

test("renders choice fields with options", () => {
  const html = render([
    { id: "id_type", type: "choice", description: "ID type", required: true, options: ["passport", "drivers_license"] },
  ]);
  assert.ok(html.includes("ID type (required)"));
  assert.ok(html.includes("passport"));
  assert.ok(html.includes("drivers_license"));
  assert.ok(html.includes("<select"));
});

test("renders binary fields with a meaningful label and indicator instead of an empty span", () => {
  const html = render([{ id: "id_scan", type: "binary", description: "ID scan", required: true }]);
  assert.ok(html.includes("ID scan (required)"));
  assert.ok(html.includes("Upload this document directly with the anchor"));
  assert.ok(html.includes("sep12-field--binary"));
  assert.ok(!html.includes("<span></span>"));
});

test("renders every field type together, including binary", () => {
  const html = render([
    { id: "full_name", type: "text", description: "Full name", required: true },
    { id: "birth_date", type: "date", description: "Birth date", required: false },
    { id: "id_type", type: "choice", description: "ID type", required: true, options: ["passport"] },
    { id: "id_scan", type: "binary", description: "ID scan", required: true },
  ]);
  assert.ok(html.includes("Full name"));
  assert.ok(html.includes("Birth date"));
  assert.ok(html.includes("ID type"));
  assert.ok(html.includes("ID scan"));
});

test("marks required fields", () => {
  const html = render([
    { id: "full_name", type: "text", description: "Full name", required: true },
    { id: "id_type", type: "choice", description: "ID type", required: true, options: ["passport"] },
  ]);
  assert.ok(html.includes("Full name (required)"));
  assert.ok(html.includes("ID type (required)"));
});
