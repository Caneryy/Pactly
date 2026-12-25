import assert from "node:assert/strict";
import { test } from "node:test";

import {
  initialSessionState,
  isSessionScopedKey,
  sessionReducer,
  type SessionStorageAdapter,
} from "../session/sessionState";
import type { Session } from "../wallet";

const session: Session = { token: "t1", walletAddress: "GWALLET" };

test("sign-in transitions", () => {
  let state = initialSessionState();
  assert.equal(state.status, "signed-out");
  state = sessionReducer(state, { type: "sign-in-started" });
  assert.equal(state.status, "signing-in");
  state = sessionReducer(state, { type: "sign-in-succeeded", session });
  assert.deepEqual(state, { status: "signed-in", session });
  state = sessionReducer(state, { type: "signed-out" });
  assert.deepEqual(state, { status: "signed-out" });
});

test("expiry moves to expired once; repeated 401s do not re-prompt", () => {
  let state = initialSessionState(session);
  state = sessionReducer(state, { type: "expired" });
  assert.equal(state.status, "expired");
  const again = sessionReducer(state, { type: "expired" });
  assert.equal(again, state);
  const signedOut = sessionReducer(initialSessionState(), { type: "expired" });
  assert.equal(signedOut.status, "signed-out");
});

test("failed re-confirmation keeps expired state with the old session", () => {
  let state = sessionReducer(initialSessionState(session), { type: "expired" });
  state = sessionReducer(state, { type: "sign-in-started" });
  state = sessionReducer(state, { type: "sign-in-failed" });
  assert.deepEqual(state, { status: "expired", session });
});

test("cross-tab external session propagates through a fake storage adapter", () => {
  let stored: Session | undefined;
  const listeners = new Set<(s: Session | undefined) => void>();
  const adapter: SessionStorageAdapter = {
    read: () => stored,
    write: (s) => {
      stored = s;
      listeners.forEach((l) => l(s));
    },
    clear: () => {
      stored = undefined;
      listeners.forEach((l) => l(undefined));
    },
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  let state = initialSessionState(adapter.read());
  const unsubscribe = adapter.subscribe((external) => {
    state = sessionReducer(state, { type: "external-session", session: external });
  });
  adapter.write(session);
  assert.equal(state.status, "signed-in");
  adapter.clear();
  assert.equal(state.status, "signed-out");
  unsubscribe();
});

test("sign-out clears session-scoped query keys only", () => {
  assert.equal(isSessionScopedKey(["me", "bookings", "GWALLET"], "GWALLET"), true);
  assert.equal(isSessionScopedKey(["admin", "disputes", "GWALLET"], "GWALLET"), true);
  assert.equal(isSessionScopedKey(["saved-shops", "GWALLET"], "GWALLET"), true);
  assert.equal(isSessionScopedKey(["categories"], "GWALLET"), false);
  assert.equal(isSessionScopedKey(["providers", "list", {}], "GWALLET"), false);
});
