import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_REPLY_LENGTH,
  REPLY_EDIT_WINDOW_SECONDS,
  canEditReply,
  starsFor,
  summaryLabel,
  textProblem,
} from "./reviews.js";

test("summaryLabel words the average and count", () => {
  assert.equal(summaryLabel({ average: 4.3, count: 12 }), "4.3 (12 reviews)");
  assert.equal(summaryLabel({ average: 5, count: 1 }), "5.0 (1 review)");
  assert.equal(summaryLabel({ average: null, count: 0 }), "No reviews yet");
  assert.equal(summaryLabel(undefined), "No reviews yet");
});

test("starsFor always returns five symbols", () => {
  assert.equal(starsFor(4), "★★★★☆");
  assert.equal(starsFor(1), "★☆☆☆☆");
  assert.equal(starsFor(9), "★★★★★");
  assert.equal(starsFor(-2), "☆☆☆☆☆");
});

test("a reply is editable only inside the window", () => {
  const reply = { text: "Thanks", createdAt: 1_000, updatedAt: 1_000 };
  assert.equal(canEditReply(null, 5_000), true);
  assert.equal(canEditReply(reply, 1_000 + REPLY_EDIT_WINDOW_SECONDS), true);
  assert.equal(canEditReply(reply, 1_000 + REPLY_EDIT_WINDOW_SECONDS + 1), false);
});

test("textProblem names an empty or too-long text", () => {
  assert.match(textProblem("   ", MAX_REPLY_LENGTH, "reply") ?? "", /Write a reply/);
  assert.match(textProblem("x".repeat(MAX_REPLY_LENGTH + 1), MAX_REPLY_LENGTH, "reply") ?? "", /at most 500/);
  assert.equal(textProblem("fine", MAX_REPLY_LENGTH, "reply"), undefined);
});
