/** Issue #271: one session context for the whole app — current session,
 * sign-in/out, status, expiry handling with a single re-confirmation
 * prompt, cross-tab sync, and session-cache clearing on sign-out. */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";

import { apiGet, ApiError, registerSessionExpiryHandler } from "../api/client";
import {
  getSession,
  parseStoredSession,
  saveSession,
  SESSION_STORAGE_KEY,
  signIn as walletSignIn,
  signOut as walletSignOut,
  type Session,
} from "../wallet";
import { SignInPanel } from "../components/SignInPanel";
import {
  initialSessionState,
  isSessionScopedKey,
  sessionReducer,
  type SessionStatus,
} from "./sessionState";

export interface SessionContextValue {
  session: Session | undefined;
  status: SessionStatus;
  signIn: () => Promise<Session>;
  signOut: () => void;
  /** Adopt a session obtained elsewhere (compat for existing call sites
   * that held `setSession`); prefer `signIn`. Passing undefined signs out. */
  setSession: (session: Session | undefined) => void;
}

const SessionContext = createContext<SessionContextValue | undefined>(undefined);

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used inside <SessionProvider>");
  return value;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [state, dispatch] = useReducer(sessionReducer, undefined, () =>
    initialSessionState(getSession()),
  );
  const stateRef = useRef(state);
  stateRef.current = state;
  const expiryPromptRef = useRef<Promise<string | undefined> | undefined>(undefined);

  const clearSessionQueries = useCallback(
    (wallet?: string) => {
      queryClient.removeQueries({
        predicate: (query) => isSessionScopedKey(query.queryKey, wallet),
      });
    },
    [queryClient],
  );

  const signIn = useCallback(async (): Promise<Session> => {
    dispatch({ type: "sign-in-started" });
    try {
      const session = await walletSignIn();
      if (stateRef.current.session && stateRef.current.session.walletAddress !== session.walletAddress) {
        clearSessionQueries(stateRef.current.session.walletAddress);
      }
      dispatch({ type: "sign-in-succeeded", session });
      return session;
    } catch (error) {
      dispatch({ type: "sign-in-failed" });
      throw error;
    }
  }, [clearSessionQueries]);

  const signOut = useCallback(() => {
    const wallet = stateRef.current.session?.walletAddress;
    walletSignOut();
    dispatch({ type: "signed-out" });
    clearSessionQueries(wallet);
  }, [clearSessionQueries]);

  const setSession = useCallback(
    (session: Session | undefined) => {
      if (!session) {
        signOut();
        return;
      }
      saveSession(session);
      dispatch({ type: "sign-in-succeeded", session });
    },
    [signOut],
  );

  // Cross-tab sync: another tab signing in/out writes localStorage.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SESSION_STORAGE_KEY) return;
      const session = parseStoredSession(event.newValue);
      if (!session) {
        clearSessionQueries(stateRef.current.session?.walletAddress);
      }
      dispatch({ type: "external-session", session });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [clearSessionQueries]);

  // Expiry: one prompt however many requests 401 at once; the API client
  // retries each failed request once with the fresh token.
  useEffect(() => {
    registerSessionExpiryHandler(() => {
      if (!expiryPromptRef.current) {
        dispatch({ type: "expired" });
        expiryPromptRef.current = signIn()
          .then((session) => session.token)
          .catch(() => undefined)
          .finally(() => {
            expiryPromptRef.current = undefined;
          });
      }
      return expiryPromptRef.current;
    });
    return () => registerSessionExpiryHandler(undefined);
  }, [signIn]);

  const value = useMemo<SessionContextValue>(
    () => ({ session: state.session, status: state.status, signIn, signOut, setSession }),
    [state, signIn, signOut, setSession],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

/** Protected route: shows the sign-in panel in place of the page; after
 * signing in the user is already on the same URL. */
export function RequireSession({ children }: { children: ReactNode }) {
  const { session, setSession } = useSession();
  if (!session) {
    return (
      <main className="page">
        <SignInPanel onSignedIn={setSession} />
      </main>
    );
  }
  return <>{children}</>;
}

/** Admin route: a signed-in non-admin sees "not available" without the
 * admin shell ever rendering. Admin-ness is probed against the backend's
 * own gate (`404 NOT_ADMIN`), never guessed client-side. */
export function RequireAdmin({ children }: { children: ReactNode }) {
  const { session, setSession } = useSession();
  const probe = useAdminProbe(session);
  if (!session) {
    return (
      <main className="page">
        <SignInPanel onSignedIn={setSession} />
      </main>
    );
  }
  if (probe === "checking") {
    return (
      <main className="page">
        <p>Checking your account…</p>
      </main>
    );
  }
  if (probe === "not-admin") {
    return (
      <main className="page">
        <h1>Not available</h1>
        <p>This page is not available for this account.</p>
      </main>
    );
  }
  return <>{children}</>;
}


function useAdminProbe(session: Session | undefined): "checking" | "admin" | "not-admin" {
  const [result, setResult] = useState<"checking" | "admin" | "not-admin">("checking");
  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    setResult("checking");
    apiGet("/admin/disputes", session.token)
      .then(() => {
        if (!cancelled) setResult("admin");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setResult(error instanceof ApiError && error.code === "NOT_ADMIN" ? "not-admin" : "admin");
      });
    return () => {
      cancelled = true;
    };
  }, [session]);
  return result;
}
