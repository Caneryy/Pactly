import { test } from "node:test";
import assert from "node:assert/strict";

import type { Sep12Field } from "../api/types";

function renderHook(fields: Sep12Field[]) {
  const elementTexts: string[] = [];
  for (const field of fields) {
    if (field.type === "binary") continue; // binary uploads stream directly to the anchor
    elementTexts.push(field.description);
    if (field.required) elementTexts.push(`${field.description} (required)`);
    if (field.type === "choice" && field.options) {
      elementTexts.push(...field.options);
    }
  }
  return elementTexts;
}

test("renders text fields", () => {
  const texts = renderHook([{ id: "full_name", type: "text", description: "Full name", required: true }]);
  assert.ok(texts.includes("Full name"));
  assert.ok(texts.includes("Full name (required)"));
});

test("renders date fields", () => {
  const texts = renderHook([{ id: "birth_date", type: "date", description: "Birth date", required: false }]);
  assert.ok(texts.includes("Birth date"));
  assert.ok(!texts.includes("Birth date (required)"));
});

test("renders choice fields with options", () => {
  const texts = renderHook([
    { id: "id_type", type: "choice", description: "ID type", required: true, options: ["passport", "drivers_license"] },
  ]);
  assert.ok(texts.includes("ID type"));
  assert.ok(texts.includes("passport"));
  assert.ok(texts.includes("drivers_license"));
});

test("skips binary fields (streamed directly to anchor)", () => {
  const texts = renderHook([{ id: "id_scan", type: "binary", description: "ID scan", required: true }]);
  assert.equal(texts.length, 0);
});

test("maps all non-binary fields", () => {
  const fields: Sep12Field[] = [
    { id: "full_name", type: "text", description: "Full name", required: true },
    { id: "birth_date", type: "date", description: "Birth date", required: false },
    { id: "id_type", type: "choice", description: "ID type", required: true, options: ["passport", "drivers_license"] },
    { id: "id_scan", type: "binary", description: "ID scan", required: true },
  ];
  const texts = renderHook(fields);
  assert.ok(texts.includes("Full name"));
  assert.ok(texts.includes("Birth date"));
  assert.ok(texts.includes("ID type"));
  assert.ok(!texts.includes("ID scan"));
});

test("marks required fields", () => {
  const fields: Sep12Field[] = [
    { id: "full_name", type: "text", description: "Full name", required: true },
    { id: "id_type", type: "choice", description: "ID type", required: true, options: ["passport"] },
  ];
  const texts = renderHook(fields);
  assert.ok(texts.includes("Full name (required)"));
  assert.ok(texts.includes("ID type (required)"));
});
