import assert from "node:assert/strict";
import { test } from "node:test";

import { resumeInit, resumeUrl } from "./resumeFlow";
import type { ResumeDescriptor, ResumeStep } from "../api/types";

const descriptor = (step: ResumeStep, extra: Partial<ResumeDescriptor> = {}): ResumeDescriptor => ({
  step,
  deadlines: {},
  nextStepLabel: "next",
  ...extra,
});

test("deploy-submitted and fund-built go straight to funding, never deploy again", () => {
  for (const step of ["deploy-submitted", "fund-built"] as const) {
    const init = resumeInit(descriptor(step), 1000);
    assert.equal(init.phase, "deployed");
    assert.equal(init.deploySubmitted, true);
    assert.equal(init.pendingEnvelope, undefined);
  }
});

test("deploy-built carries the stored envelope; expired envelope rebuilds with a reason", () => {
  const fresh = resumeInit(
    descriptor("deploy-built", { envelopeXdr: "XDR", envelopeKind: "deploy", deadlines: { envelopeExpiresAt: 2000 } }),
    1000,
  );
  assert.deepEqual(fresh.pendingEnvelope, { xdr: "XDR", kind: "deploy" });
  assert.equal(fresh.envelopeExpired, false);
  const stale = resumeInit(
    descriptor("deploy-built", { envelopeXdr: "XDR", deadlines: { envelopeExpiresAt: 999 } }),
    1000,
  );
  assert.equal(stale.pendingEnvelope, undefined);
  assert.equal(stale.envelopeExpired, true);
  assert.match(stale.notice ?? "", /signing again/);
});

test("confirming polls, locked and terminal states initialise plainly", () => {
  assert.equal(resumeInit(descriptor("confirming"), 0).confirming, true);
  assert.equal(resumeInit(descriptor("confirming"), 0).phase, "reconciling");
  assert.equal(resumeInit(descriptor("locked"), 0).phase, "locked");
  assert.equal(resumeInit(descriptor("hold"), 0).phase, "idle");
  assert.match(resumeInit(descriptor("expired"), 0).notice ?? "", /expired/);
  assert.match(resumeInit(descriptor("declined"), 0).notice ?? "", /declined/);
});

test("resume url encodes the booking id", () => {
  assert.equal(resumeUrl("a/b"), "/bookings/a%2Fb/resume");
});
