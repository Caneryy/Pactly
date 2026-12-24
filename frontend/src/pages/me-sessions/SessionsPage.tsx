import { useEffect, useState } from "react";
import { apiDelete, apiGet } from "../../api/client";
import { PageMasthead } from "../../components/PageMasthead";
import { SignInPanel } from "../../components/SignInPanel";
import { getSession, signOut, type Session } from "../../wallet";

interface DeviceSession {
  id: string;
  device: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
  current: boolean;
}

export function SessionsPage() {
  const [session, setSession] = useState<Session | undefined>(() => getSession());
  const [sessions, setSessions] = useState<DeviceSession[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    void apiGet<{ sessions: DeviceSession[] }>("/me/sessions", session.token)
      .then((result) => { if (!cancelled) setSessions(result.sessions); })
      .catch(() => { if (!cancelled) setError("Could not load your devices. Try again."); });
    return () => { cancelled = true; };
  }, [session]);

  async function endSession(device: DeviceSession): Promise<void> {
    if (!session) return;
    try {
      await apiDelete(`/me/sessions/${encodeURIComponent(device.id)}`, session.token);
      if (device.current) {
        signOut();
        setSession(undefined);
      } else {
        setSessions((items) => items.map((item) => item.id === device.id ? { ...item, revokedAt: Date.now() } : item));
      }
    } catch { setError("Could not end that session. Try again."); }
  }

  return (
    <div className="page">
      <PageMasthead title="Your devices" lede="See where you are signed in and end a session you no longer use." />
      {!session ? <SignInPanel onSignedIn={setSession} /> : <>
        {error && <div className="banner banner--alert" role="alert"><p>{error}</p></div>}
        <div className="booking-list">
          {sessions.map((device) => <div className="booking-card" key={device.id}>
            <h2>{device.device}{device.current ? " · This device" : ""}</h2>
            <p>Signed in {new Date(device.createdAt).toLocaleString()}</p>
            <p>Last used {new Date(device.lastSeenAt).toLocaleString()}</p>
            {device.revokedAt === null ? <button type="button" className="button-ghost" onClick={() => void endSession(device)}>End session</button> : <p>Ended</p>}
          </div>)}
        </div>
      </>}
    </div>
  );
}
