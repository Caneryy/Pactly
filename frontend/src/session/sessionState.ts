/** Issue #271: pure session state machine, unit-tested with fakes.
 * The React provider is a thin shell over these transitions. */
import type { Session } from "../wallet";

export type SessionStatus = "signed-out" | "signing-in" | "signed-in" | "expired";

export interface SessionState {
  status: SessionStatus;
  session?: Session;
}

export type SessionEvent =
  | { type: "sign-in-started" }
  | { type: "sign-in-succeeded"; session: Session }
  | { type: "sign-in-failed" }
  | { type: "signed-out" }
  | { type: "expired" }
  | { type: "external-session"; session?: Session };

export const initialSessionState = (session?: Session): SessionState =>
  session ? { status: "signed-in", session } : { status: "signed-out" };

export function sessionReducer(state: SessionState, event: SessionEvent): SessionState {
  switch (event.type) {
    case "sign-in-started":
      return { status: "signing-in", session: state.session };
    case "sign-in-succeeded":
      return { status: "signed-in", session: event.session };
    case "sign-in-failed":
      return state.session ? { status: "expired", session: state.session } : { status: "signed-out" };
    case "signed-out":
      return { status: "signed-out" };
    case "expired":
      // One expiry transition only: repeated 401s while already expired
      // (or signed out) do not re-prompt.
      return state.status === "signed-in" ? { status: "expired", session: state.session } : state;
    case "external-session":
      return event.session
        ? { status: "signed-in", session: event.session }
        : { status: "signed-out" };
  }
}

/** Storage shape the provider needs; faked in tests. */
export interface SessionStorageAdapter {
  read(): Session | undefined;
  write(session: Session): void;
  clear(): void;
  /** Subscribe to other tabs' changes; returns unsubscribe. */
  subscribe(listener: (session: Session | undefined) => void): () => void;
}

/** Query keys fetched with a session: cleared on sign-out so the next
 * wallet never sees the previous wallet's data. */
export function isSessionScopedKey(queryKey: readonly unknown[], wallet?: string): boolean {
  const [head] = queryKey;
  if (head === "me" || head === "admin" || head === "saved-shops" || head === "bookings") return true;
  return wallet !== undefined && queryKey.includes(wallet);
}
