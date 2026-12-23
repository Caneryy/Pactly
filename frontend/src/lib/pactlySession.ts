/** Browser session state shared by the wallet and HTTP client. */
export interface StoredSession {
  token: string;
  walletAddress: string;
  renewalToken?: string;
  expiresAt?: number;
  sessionId?: string;
  passkeyContractId?: string;
}

const KEY = "pactly.session";
const RENEW_EARLY_MS = 60_000;
let pendingRenewal: Promise<StoredSession | undefined> | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let scheduledToken: string | undefined;

/** Lets same-tab listeners (the booking stream) follow sign-in, renewal and sign-out. */
function announceSessionChange(): void {
  if (typeof window !== "undefined" && typeof Event !== "undefined") window.dispatchEvent(new Event("pactly-session-change"));
}

export function readSession(): StoredSession | undefined {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return undefined;
    const session = JSON.parse(raw) as StoredSession;
    if (typeof session.token !== "string" || typeof session.walletAddress !== "string" || session.walletAddress.startsWith("C")) {
      sessionStorage.removeItem(KEY);
      return undefined;
    }
    scheduleRenewal(session);
    return session;
  } catch { return undefined; }
}

function scheduleRenewal(session: StoredSession): void {
  if (scheduledToken === session.token) return;
  if (timer) clearTimeout(timer);
  scheduledToken = session.token;
  if (!session.renewalToken || !session.expiresAt) return;
  timer = setTimeout(() => { void renewSession(session.token).catch(() => undefined); },
    Math.max(0, session.expiresAt - Date.now() - RENEW_EARLY_MS));
}

export function writeSession(session: StoredSession): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(session));
    scheduleRenewal(session);
  } catch { /* Storage is best effort. */ }
  announceSessionChange();
}

export function clearSession(): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
  scheduledToken = undefined;
  try { sessionStorage.removeItem(KEY); } catch { /* Storage is best effort. */ }
  announceSessionChange();
}

/** A single in-flight rotation per tab prevents concurrent API calls from reusing a spent token. */
export async function renewSession(token: string): Promise<StoredSession | undefined> {
  const current = readSession();
  if (!current || !current.renewalToken) return undefined;
  if (current.token !== token) return current;
  if (!pendingRenewal) {
    pendingRenewal = (async () => {
      const response = await fetch("/api/auth/renew", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ renewalToken: current.renewalToken }),
      });
      if (!response.ok) {
        if (response.status === 401 && readSession()?.token === current.token) clearSession();
        return undefined;
      }
      const renewed = await response.json() as StoredSession;
      // A sign-out during the request must not restore the session.
      if (readSession()?.token !== current.token) return undefined;
      const next = { ...current, ...renewed };
      writeSession(next);
      return next;
    })().finally(() => { pendingRenewal = undefined; });
  }
  return pendingRenewal;
}

export async function tokenForRequest(token?: string): Promise<string | undefined> {
  if (!token) return undefined;
  const current = readSession();
  if (!current || current.token !== token) return token;
  if (!current.expiresAt || current.expiresAt - Date.now() > RENEW_EARLY_MS) return token;
  try { return (await renewSession(token))?.token ?? token; }
  catch { return token; }
}
