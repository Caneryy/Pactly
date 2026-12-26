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

/** Issue #271: the session is mirrored in localStorage so sign-in/out (and
 * silent renewal) in one tab reaches the others via the `storage` event;
 * sessionStorage alone is per-tab and cannot sync. Both copies are written
 * and cleared together; a legacy sessionStorage-only value is migrated on
 * first read. Each storage is guarded separately -- either may be
 * unavailable (private browsing, non-browser tests). */
function parseSession(raw: string | null): StoredSession | undefined {
  if (!raw) return undefined;
  try {
    const session = JSON.parse(raw) as StoredSession;
    if (typeof session.token !== "string" || typeof session.walletAddress !== "string" || session.walletAddress.startsWith("C")) {
      return undefined;
    }
    return session;
  } catch { return undefined; }
}

function readStored(storage: () => Storage): StoredSession | undefined {
  try { return parseSession(storage().getItem(KEY)); } catch { return undefined; }
}

export function readSession(): StoredSession | undefined {
  const fromLocal = readStored(() => localStorage);
  if (fromLocal) {
    scheduleRenewal(fromLocal);
    return fromLocal;
  }
  const legacy = readStored(() => sessionStorage);
  if (!legacy) {
    // Drop an unparseable/legacy-kit value rather than re-reading it forever.
    try { if (localStorage.getItem(KEY)) localStorage.removeItem(KEY); } catch { /* best effort */ }
    try { if (sessionStorage.getItem(KEY)) sessionStorage.removeItem(KEY); } catch { /* best effort */ }
    return undefined;
  }
  storeSession(legacy);
  return legacy;
}

function scheduleRenewal(session: StoredSession): void {
  if (scheduledToken === session.token) return;
  if (timer) clearTimeout(timer);
  scheduledToken = session.token;
  if (!session.renewalToken || !session.expiresAt) return;
  timer = setTimeout(() => { void renewSession(session.token).catch(() => undefined); },
    Math.max(0, session.expiresAt - Date.now() - RENEW_EARLY_MS));
}

function storeSession(session: StoredSession): void {
  try { localStorage.setItem(KEY, JSON.stringify(session)); } catch { /* Storage is best effort. */ }
  try { sessionStorage.setItem(KEY, JSON.stringify(session)); } catch { /* Storage is best effort. */ }
  scheduleRenewal(session);
}

export function writeSession(session: StoredSession): void {
  storeSession(session);
  announceSessionChange();
}

export function clearSession(): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
  scheduledToken = undefined;
  try { localStorage.removeItem(KEY); } catch { /* Storage is best effort. */ }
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
