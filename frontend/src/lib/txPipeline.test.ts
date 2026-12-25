import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError } from "../api/client.js";
import {
  classifyPipelineFailure,
  describePipelineFailure,
  FAILURE_MESSAGES,
  RECOVERY_BY_FAILURE_CLASS,
  runTxPipeline,
  type PipelineFailureClass,
  type PipelineStage,
  type TxPipelineOptions,
} from "./txPipeline.js";

const ACTION = "Release deposit";

/** Stage names as a screen would render them, failure carrying its stage. */
function stageNames(stages: PipelineStage[]): string[] {
  return stages.map((stage) =>
    typeof stage === "string" ? stage : `failure:${stage.stage}`,
  );
}

interface Fakes {
  options: TxPipelineOptions<string>;
  stages: PipelineStage[];
  calls: { assertion: number; build: (string | undefined)[]; sign: string[]; submit: string[]; confirm: string[] };
}

function fakes(overrides: Partial<TxPipelineOptions<string>> = {}): Fakes {
  const stages: PipelineStage[] = [];
  const calls: Fakes["calls"] = { assertion: 0, build: [], sign: [], submit: [], confirm: [] };
  const options: TxPipelineOptions<string> = {
    action: ACTION,
    assertionScope: async () => {
      calls.assertion += 1;
      return "assertion-token";
    },
    build: async (assertionToken) => {
      calls.build.push(assertionToken);
      return { unsignedXdr: "unsigned-xdr" };
    },
    sign: async (unsignedXdr) => {
      calls.sign.push(unsignedXdr);
      return "signed-xdr";
    },
    submit: async (signedXdr) => {
      calls.submit.push(signedXdr);
      return "submitted";
    },
    confirm: async (signedXdr) => {
      calls.confirm.push(signedXdr);
      return "applied" as const;
    },
    onStage: (stage) => stages.push(stage),
    ...overrides,
  };
  return { options, stages, calls };
}

function apiError(code: string, status: number, message = code): ApiError {
  return new ApiError({ code, message }, status);
}

test("full run visits every stage in order and threads token/XDR through", async () => {
  const { options, stages, calls } = fakes();
  const result = await runTxPipeline(options);

  assert.equal(result.status, "done");
  if (result.status !== "done") return;
  assert.equal(result.nothingToSign, false);
  assert.equal(result.signedXdr, "signed-xdr");
  assert.equal(result.submitResult, "submitted");
  assert.deepEqual(stageNames(stages), [
    "awaiting-confirmation",
    "building",
    "signing",
    "submitting",
    "confirming",
    "done",
  ]);
  assert.deepEqual(calls.build, ["assertion-token"]);
  assert.deepEqual(calls.sign, ["unsigned-xdr"]);
  assert.deepEqual(calls.submit, ["signed-xdr"]);
  assert.deepEqual(calls.confirm, ["signed-xdr"]);
});

test("without assertion/confirm those stages are skipped", async () => {
  const { options, stages, calls } = fakes({ assertionScope: undefined, confirm: undefined });
  const result = await runTxPipeline(options);

  assert.equal(result.status, "done");
  assert.deepEqual(stageNames(stages), ["building", "signing", "submitting", "done"]);
  assert.deepEqual(calls.build, [undefined]);
});

test("build returning nothing-to-sign is done with no sign/submit", async () => {
  for (const built of [{ unsignedXdr: null }, { unsignedXdr: undefined }, null, undefined]) {
    const { options, stages, calls } = fakes({ build: async () => built });
    const result = await runTxPipeline(options);

    assert.equal(result.status, "done");
    if (result.status !== "done") return;
    assert.equal(result.nothingToSign, true);
    assert.deepEqual(stageNames(stages), ["awaiting-confirmation", "building", "done"]);
    assert.deepEqual(calls.sign, []);
    assert.deepEqual(calls.submit, []);
    assert.deepEqual(calls.confirm, []);
  }
});

test("each failure class carries its one recovery, stage, and message", async () => {
  const cases: {
    name: string;
    overrides: Partial<TxPipelineOptions<string>>;
    failureClass: PipelineFailureClass;
    stage: string;
  }[] = [
    {
      name: "prompt cancelled at signing",
      overrides: {
        sign: async () => {
          const error = new Error("closed");
          error.name = "SignInCancelledError";
          throw error;
        },
      },
      failureClass: "prompt-cancelled",
      stage: "signing",
    },
    {
      name: "confirmation expired at build",
      overrides: {
        build: async () => {
          throw apiError("ASSERTION_STALE", 403, "Your passkey confirmation has expired.");
        },
      },
      failureClass: "confirmation-expired",
      stage: "building",
    },
    {
      name: "session expired at build",
      overrides: {
        build: async () => {
          throw apiError("UNAUTHORIZED", 401, "Your session ended.");
        },
      },
      failureClass: "session-expired",
      stage: "building",
    },
    {
      name: "transaction expired at submit",
      overrides: {
        submit: async () => {
          throw apiError("tx_too_late", 400, "Transaction too late.");
        },
      },
      failureClass: "transaction-expired",
      stage: "submitting",
    },
    {
      name: "network rejected at submit",
      overrides: {
        submit: async () => {
          throw apiError("PAYMENT_FAILED", 502, "The payment could not be completed.");
        },
      },
      failureClass: "network-rejected",
      stage: "submitting",
    },
    {
      name: "service unavailable at build",
      overrides: {
        build: async () => {
          throw apiError("ESCROW_UNAVAILABLE", 503, "Trustless Work is unavailable right now.");
        },
      },
      failureClass: "service-unavailable",
      stage: "building",
    },
    {
      name: "connection lost on submit, no status check",
      overrides: {
        confirm: undefined,
        submit: async () => {
          throw apiError("NETWORK", 0, "Connection dropped.");
        },
      },
      failureClass: "connection-lost-unknown-outcome",
      stage: "submitting",
    },
  ];

  for (const { name, overrides, failureClass, stage } of cases) {
    const { options, stages } = fakes(overrides);
    const result = await runTxPipeline(options);

    assert.equal(result.status, "failed", name);
    if (result.status !== "failed") return;
    assert.equal(result.failure.failureClass, failureClass, name);
    assert.equal(result.failure.stage, stage, name);
    assert.equal(result.failure.recovery, RECOVERY_BY_FAILURE_CLASS[failureClass], name);
    assert.equal(result.failure.message, describePipelineFailure(ACTION, result.failure), name);
    assert.ok(result.failure.message.includes(ACTION), name);
    assert.equal(stageNames(stages).at(-1), `failure:${stage}`, name);
  }
});

test("recoveries are the specified one per class", () => {
  assert.deepEqual(RECOVERY_BY_FAILURE_CLASS, {
    "prompt-cancelled": "retry-same-stage",
    "confirmation-expired": "retry-same-stage",
    "session-expired": "sign-in-again",
    "transaction-expired": "rebuild",
    "network-rejected": "rebuild",
    "service-unavailable": "retry-same-stage",
    "connection-lost-unknown-outcome": "wait-and-check-status",
  });
});

test("network-rejected keeps the server reason in the failure and message", async () => {
  const { options } = fakes({
    submit: async () => {
      throw apiError("XDR_MISMATCH", 409, "That transaction no longer matches.");
    },
  });
  const result = await runTxPipeline(options);

  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.equal(result.failure.reason, "That transaction no longer matches.");
  assert.equal(result.failure.code, "XDR_MISMATCH");
  assert.equal(result.failure.status, 409);
  assert.ok(result.failure.message.includes("That transaction no longer matches."));
  // A rejected envelope is never offered for resubmission.
  assert.equal(result.retrySubmit, undefined);
  assert.equal(result.signedXdr, "signed-xdr");
});

test("classification: ApiError codes/status, cancelled names, generic errors", () => {
  assert.equal(classifyPipelineFailure(apiError("ASSERTION_REQUIRED", 403), "building").failureClass, "confirmation-expired");
  assert.equal(classifyPipelineFailure(apiError("whatever", 401), "submitting").failureClass, "session-expired");
  // A signature mismatch is not a dead session.
  assert.equal(classifyPipelineFailure(apiError("ANCHOR_AUTH_FAILED", 401), "building").failureClass, "network-rejected");
  assert.equal(classifyPipelineFailure(apiError("ESCROW_REJECTED", 502), "submitting").failureClass, "network-rejected");
  assert.equal(classifyPipelineFailure(apiError("QUOTE_UNAVAILABLE", 503), "building").failureClass, "service-unavailable");
  assert.equal(classifyPipelineFailure(apiError("NETWORK", 0), "building").failureClass, "service-unavailable");
  assert.equal(classifyPipelineFailure(apiError("NETWORK", 0), "submitting").failureClass, "connection-lost-unknown-outcome");
  assert.equal(classifyPipelineFailure(apiError("PAYMENT_UNAVAILABLE", 503), "building").failureClass, "service-unavailable");
  assert.equal(classifyPipelineFailure(apiError("PAYMENT_UNAVAILABLE", 503), "submitting").failureClass, "connection-lost-unknown-outcome");

  const cancelled = new Error("closed");
  cancelled.name = "NotAllowedError";
  assert.equal(classifyPipelineFailure(cancelled, "awaiting-confirmation").failureClass, "prompt-cancelled");

  assert.equal(classifyPipelineFailure(new TypeError("Failed to fetch"), "submitting").failureClass, "connection-lost-unknown-outcome");
  assert.equal(classifyPipelineFailure(new TypeError("Failed to fetch"), "building").failureClass, "service-unavailable");
  assert.equal(classifyPipelineFailure(new Error("wallet said no"), "signing").failureClass, "prompt-cancelled");
  assert.equal(classifyPipelineFailure(new Error("boom"), "building").failureClass, "network-rejected");
});

test("kept-envelope retry resubmits the same signed XDR without re-signing", async () => {
  let attempts = 0;
  const { options, stages, calls } = fakes({
    submit: async (signedXdr) => {
      calls.submit.push(signedXdr);
      attempts += 1;
      if (attempts === 1) {
        throw apiError("ESCROW_UNAVAILABLE", 503, "Trustless Work is unavailable right now.");
      }
      return "submitted";
    },
  });
  const result = await runTxPipeline(options);

  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.equal(result.failure.failureClass, "service-unavailable");
  assert.ok(result.retrySubmit);

  const retried = await result.retrySubmit!();
  assert.equal(retried.status, "done");
  assert.deepEqual(calls.sign, ["unsigned-xdr"]); // signed exactly once
  assert.equal(calls.build.length, 1); // built exactly once
  assert.deepEqual(calls.submit, ["signed-xdr", "signed-xdr"]); // same envelope
  assert.deepEqual(stageNames(stages), [
    "awaiting-confirmation",
    "building",
    "signing",
    "submitting",
    "failure:submitting",
    "submitting",
    "confirming",
    "done",
  ]);
});

test("session-expired on submit can retrySubmit the kept envelope after sign-in", async () => {
  let attempts = 0;
  const { options, calls } = fakes({
    submit: async (signedXdr) => {
      calls.submit.push(signedXdr);
      attempts += 1;
      if (attempts === 1) {
        throw apiError("UNAUTHORIZED", 401, "Your session ended.");
      }
      return "submitted";
    },
  });
  const result = await runTxPipeline(options);

  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.equal(result.failure.recovery, "sign-in-again");
  const retried = await result.retrySubmit!();
  assert.equal(retried.status, "done");
  assert.equal(calls.sign.length, 1);
  assert.deepEqual(calls.submit, ["signed-xdr", "signed-xdr"]);
});

test("unknown outcome goes to the status check, never a resubmission", async () => {
  const { options, stages, calls } = fakes({
    submit: async (signedXdr) => {
      calls.submit.push(signedXdr);
      throw apiError("NETWORK", 0, "Connection dropped.");
    },
    confirm: async (signedXdr) => {
      calls.confirm.push(signedXdr);
      return "applied" as const;
    },
  });
  const result = await runTxPipeline(options);

  assert.equal(result.status, "done");
  if (result.status !== "done") return;
  assert.equal(result.recoveredViaStatusCheck, true);
  assert.deepEqual(calls.submit, ["signed-xdr"]); // submitted exactly once
  assert.deepEqual(calls.confirm, ["signed-xdr"]);
  assert.deepEqual(stageNames(stages), [
    "awaiting-confirmation",
    "building",
    "signing",
    "submitting",
    "confirming",
    "done",
  ]);
});

test("unknown outcome not applied/unknown fails wait-and-check; checkStatus can resolve it", async () => {
  let checks = 0;
  const { options, calls } = fakes({
    submit: async (signedXdr) => {
      calls.submit.push(signedXdr);
      throw apiError("NETWORK", 0, "Connection dropped.");
    },
    confirm: async (signedXdr) => {
      calls.confirm.push(signedXdr);
      checks += 1;
      return checks === 1 ? ("not-applied" as const) : ("applied" as const);
    },
  });
  const result = await runTxPipeline(options);

  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.equal(result.failure.failureClass, "connection-lost-unknown-outcome");
  assert.equal(result.failure.recovery, "wait-and-check-status");
  assert.equal(result.retrySubmit, undefined); // never blind resubmission
  assert.ok(result.checkStatus);
  assert.deepEqual(calls.submit, ["signed-xdr"]);

  const checked = await result.checkStatus!();
  assert.equal(checked.status, "done");
  assert.deepEqual(calls.submit, ["signed-xdr"]); // still never resubmitted
});

test("unknown outcome with a failing status check stays unknown", async () => {
  const { options, calls } = fakes({
    submit: async (signedXdr) => {
      calls.submit.push(signedXdr);
      throw apiError("NETWORK", 0, "Connection dropped.");
    },
    confirm: async () => {
      throw apiError("NETWORK", 0, "Connection dropped.");
    },
  });
  const result = await runTxPipeline(options);

  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.equal(result.failure.failureClass, "connection-lost-unknown-outcome");
  assert.equal(result.failure.stage, "submitting");
  assert.equal(result.retrySubmit, undefined);
  assert.deepEqual(calls.submit, ["signed-xdr"]);
});

test("expired envelope is not retried: retrySubmit fails transaction-expired", async () => {
  let nowMs = 1_000_000;
  const { options, calls } = fakes({
    now: () => nowMs,
    build: async () => ({ unsignedXdr: "unsigned-xdr", maxTime: 2_000 }), // expires 2_000_000ms
    submit: async (signedXdr) => {
      calls.submit.push(signedXdr);
      throw apiError("ESCROW_UNAVAILABLE", 503, "unavailable");
    },
  });
  const result = await runTxPipeline(options);

  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.ok(result.retrySubmit);
  assert.deepEqual(calls.submit, ["signed-xdr"]);

  nowMs = 2_000_000; // time bounds have passed before the retry is tapped
  const retried = await result.retrySubmit!();
  assert.equal(retried.status, "failed");
  if (retried.status !== "failed") return;
  assert.equal(retried.failure.failureClass, "transaction-expired");
  assert.equal(retried.failure.recovery, "rebuild");
  assert.equal(retried.retrySubmit, undefined);
  assert.deepEqual(calls.submit, ["signed-xdr"]); // not resubmitted
  assert.equal(calls.sign.length, 1);
});

test("envelope already expired after build is never signed", async () => {
  const { options, stages, calls } = fakes({
    now: () => 5_000_000,
    build: async () => ({ unsignedXdr: "unsigned-xdr", envelopeExpiresAtMs: 4_000_000 }),
  });
  const result = await runTxPipeline(options);

  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.equal(result.failure.failureClass, "transaction-expired");
  assert.deepEqual(calls.sign, []);
  assert.deepEqual(calls.submit, []);
  assert.deepEqual(stageNames(stages), [
    "awaiting-confirmation",
    "building",
    "signing",
    "failure:signing",
  ]);
});

test("confirm reporting unknown after a successful submit offers checkStatus, not retrySubmit", async () => {
  let checks = 0;
  const { options, calls } = fakes({
    confirm: async (signedXdr) => {
      calls.confirm.push(signedXdr);
      checks += 1;
      return checks === 1 ? ("unknown" as const) : ("applied" as const);
    },
  });
  const result = await runTxPipeline(options);

  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.equal(result.failure.failureClass, "connection-lost-unknown-outcome");
  assert.equal(result.failure.stage, "confirming");
  assert.equal(result.retrySubmit, undefined);
  const checked = await result.checkStatus!();
  assert.equal(checked.status, "done");
  assert.deepEqual(calls.submit, ["signed-xdr"]);
});

test("message table covers every class and interpolates action and reason", () => {
  const classes = Object.keys(RECOVERY_BY_FAILURE_CLASS) as PipelineFailureClass[];
  for (const failureClass of classes) {
    assert.ok(FAILURE_MESSAGES[failureClass].includes("{action}"), failureClass);
    const message = describePipelineFailure(ACTION, failureClass);
    assert.ok(message.includes(ACTION), failureClass);
    assert.ok(!message.includes("{"), failureClass);
  }
  assert.ok(
    describePipelineFailure(ACTION, "network-rejected").includes(
      "the network rejected that transaction.",
    ),
  );
});
