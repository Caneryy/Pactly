import { test } from "node:test";
import assert from "node:assert/strict";

import { isAnchorCompletionMessage, isTrustedAnchorOrigin } from "./anchorPopup";

const HOME = "tr-mock-anchor.fly.dev";

test("a message from the anchor's own https origin is trusted", () => {
  assert.equal(isAnchorCompletionMessage(`https://${HOME}`, { type: "sep24_transfer_completed" }, HOME), true);
  assert.equal(isTrustedAnchorOrigin(`https://${HOME}`, HOME), true);
});

test("a completion message from an unexpected origin is refused even with the right type", () => {
  assert.equal(isAnchorCompletionMessage("https://evil.example", { type: "sep24_transfer_completed" }, HOME), false);
  assert.equal(isAnchorCompletionMessage(`https://evil.${HOME}`, { type: "sep24_transfer_completed" }, HOME), false);
  assert.equal(isAnchorCompletionMessage(`https://${HOME}.evil.example`, { type: "sep24_transfer_completed" }, HOME), false);
  assert.equal(isAnchorCompletionMessage("http://tr-mock-anchor.fly.dev", { type: "sep24_transfer_completed" }, HOME), false);
});

test("a non-completion message from the anchor origin is not treated as completion", () => {
  assert.equal(isAnchorCompletionMessage(`https://${HOME}`, { type: "sep24_loaded" }, HOME), false);
  assert.equal(isAnchorCompletionMessage(`https://${HOME}`, null, HOME), false);
});

test("malformed origins and domains are never trusted", () => {
  assert.equal(isTrustedAnchorOrigin("not a url", HOME), false);
  assert.equal(isTrustedAnchorOrigin("https://evil.example", ""), false);
  assert.equal(isAnchorCompletionMessage("", { status: "completed" }, HOME), false);
});
