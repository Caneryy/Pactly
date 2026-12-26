import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ReviewList, type ReviewListProps } from "../src/components/ReviewList.js";

const NOW = 1_800_000_000;
const base = {
  id: "r1",
  bookingId: "b1",
  rating: 4,
  comment: "Very good",
  createdAt: NOW - 86_400,
  reply: null,
};

function render(overrides: Partial<ReviewListProps> = {}): string {
  return renderToStaticMarkup(
    createElement(ReviewList, { reviews: [base], summary: { average: 4, count: 1 }, nowSeconds: NOW, ...overrides }),
  );
}

test("shows the average, the count, the stars and the comment", () => {
  const html = render();
  assert.ok(html.includes("4.0 (1 review)"));
  assert.ok(html.includes("★★★★☆"));
  assert.ok(html.includes("Very good"));
});

test("renders a comment as text, never as markup or a link", () => {
  const html = render({
    reviews: [{ ...base, comment: '<script>alert(1)</script><a href="http://evil">x</a>' }],
  });
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes('<a href="http://evil"'));
  assert.ok(html.includes("&lt;script&gt;"));
});

test("an empty list says so, and the summary says there are none", () => {
  const html = render({ reviews: [], summary: { average: null, count: 0 } });
  assert.ok(html.includes("No reviews yet"));
});

test("only the owner sees the reply button, and only inside the edit window", () => {
  const onReply = async () => {};
  assert.ok(!render({ canReply: false, onReply }).includes(">Reply<"));
  assert.ok(render({ canReply: true, onReply }).includes(">Reply<"));
  const replied = { ...base, reply: { text: "Thanks!", createdAt: NOW - 60, updatedAt: NOW - 60 } };
  assert.ok(render({ reviews: [replied], canReply: true, onReply }).includes("Edit reply"));
  const stale = { ...base, reply: { text: "Thanks!", createdAt: NOW - 3_600, updatedAt: NOW - 3_600 } };
  const html = render({ reviews: [stale], canReply: true, onReply });
  assert.ok(html.includes("Thanks!"));
  assert.ok(!html.includes("Edit reply"));
});

test("the report button appears only when reporting is allowed", () => {
  const onReport = async () => {};
  assert.ok(!render({ canReport: false, onReport }).includes("Report this review"));
  assert.ok(render({ canReport: true, onReport }).includes("Report this review"));
});

test("the shop's reply is shown under the review", () => {
  const html = render({ reviews: [{ ...base, reply: { text: "See you soon", createdAt: NOW - 10, updatedAt: NOW - 10 } }] });
  assert.ok(html.includes("Reply from the shop"));
  assert.ok(html.includes("See you soon"));
});
