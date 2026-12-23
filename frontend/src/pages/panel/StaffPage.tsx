import { useState } from "react";
import { Link } from "react-router";

import { ApiError } from "../../api/client";
import { useOwnProviderProfile, useOwnStaff, useStaffMutations } from "../../api/hooks";
import type { OwnStaff } from "../../api/types";
import { PageMasthead } from "../../components/PageMasthead";
import { SignInPanel } from "../../components/SignInPanel";
import { weeklyHoursToSlots } from "../../lib/staff";
import { formatSlotWeekdayTime } from "../../lib/time";
import { getSession, type Session } from "../../wallet";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const first = error.details && typeof error.details === "object" ? Object.values(error.details as Record<string, unknown>)[0] : undefined;
    return typeof first === "string" ? first : error.message;
  }
  return "Something went wrong. Nothing was changed.";
}

/** Issue #359: the shop's staff. Each member has their own hours; money still
 * goes to the shop's wallet. */
export function StaffPage() {
  const [session, setSession] = useState<Session | undefined>(() => getSession());
  const staffQuery = useOwnStaff(session);
  const profileQuery = useOwnProviderProfile(session);
  const { create, update, setSlots } = useStaffMutations(session);
  const [notice, setNotice] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [name, setName] = useState("");
  const [bio, setBio] = useState("");
  const [wallet, setWallet] = useState("");

  if (!session) {
    return (
      <div className="page">
        <PageMasthead eyebrow="Provider panel" title="Staff" lede="Sign in to manage your team." />
        <SignInPanel onSignedIn={setSession} onRateLimited={() => setError("Too many sign-in attempts. Please wait a moment.")} />
        {error && <p className="banner" role="alert">{error}</p>}
      </div>
    );
  }

  async function run(action: () => Promise<unknown>, done: string): Promise<boolean> {
    setError(undefined);
    setNotice(undefined);
    try {
      await action();
      setNotice(done);
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    }
  }

  async function handleAdd(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const ok = await run(
      () => create.mutateAsync({ displayName: name, bio, ...(wallet.trim() ? { walletAddress: wallet.trim() } : {}) }),
      "Staff member added. Set their hours below.",
    );
    if (ok) {
      setName("");
      setBio("");
      setWallet("");
    }
  }

  const members = staffQuery.data?.staff ?? [];
  const sessionMinutes = profileQuery.data?.sessionLengthMinutes ?? 60;

  return (
    <div className="page">
      <PageMasthead
        eyebrow="Provider panel"
        title="Staff"
        lede="Each person has their own hours and bookings. Payments still go to your shop's wallet."
        actions={<Link to="/panel/availability">Availability &amp; rules</Link>}
      />
      {notice && <p className="banner" role="status">{notice}</p>}
      {error && <p className="banner" role="alert">{error}</p>}

      <form onSubmit={handleAdd} style={{ display: "grid", gap: "var(--space-2)", maxWidth: 420 }}>
        <h2 style={{ fontSize: "var(--text-18)" }}>Add a staff member</h2>
        <label>
          Name
          <input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required />
        </label>
        <label>
          Short bio (optional)
          <input value={bio} onChange={(event) => setBio(event.target.value)} maxLength={300} />
        </label>
        <label>
          Their Stellar address (optional, lets them see their own bookings)
          <input value={wallet} onChange={(event) => setWallet(event.target.value)} placeholder="G…" />
        </label>
        <button type="submit" className="button-primary" disabled={create.isPending || name.trim() === ""}>
          Add
        </button>
      </form>

      {staffQuery.isLoading && <p>Loading your team…</p>}
      {members.length === 0 && !staffQuery.isLoading && <p className="muted">No staff yet. Your own calendar works as before.</p>}
      {members.map((member) => (
        <StaffCard
          key={member.id}
          member={member}
          sessionMinutes={sessionMinutes}
          timeZone={profileQuery.data?.timezone}
          busy={update.isPending || setSlots.isPending}
          onToggle={() =>
            run(async () => {
              const result = await update.mutateAsync({ id: member.id, isActive: !member.isActive });
              if (member.isActive && result.futureBookingsKept > 0) {
                setNotice(`${member.displayName} is off the booking page. ${result.futureBookingsKept} upcoming booking(s) stay with them.`);
              }
            }, member.isActive ? `${member.displayName} is off the booking page.` : `${member.displayName} is back on the booking page.`)
          }
          onSaveSlots={(slots) => run(() => setSlots.mutateAsync({ id: member.id, slots }), `${member.displayName}'s hours were saved.`)}
        />
      ))}
    </div>
  );
}

interface StaffCardProps {
  member: OwnStaff;
  sessionMinutes: number;
  timeZone: string | undefined;
  busy: boolean;
  onToggle: () => void;
  onSaveSlots: (slots: number[]) => void;
}

function StaffCard({ member, sessionMinutes, timeZone, busy, onToggle, onSaveSlots }: StaffCardProps) {
  const [days, setDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [from, setFrom] = useState("09:00");
  const [to, setTo] = useState("17:00");
  const [weeks, setWeeks] = useState(4);
  const preview = weeklyHoursToSlots({ days, from, to, sessionMinutes, daysAhead: weeks * 7 });

  return (
    <section className="card" style={{ marginTop: "var(--space-6)" }} aria-label={member.displayName}>
      <h2 style={{ fontSize: "var(--text-18)" }}>
        {member.displayName} {!member.isActive && <span className="muted">(not taking bookings)</span>}
      </h2>
      {member.bio && <p className="muted">{member.bio}</p>}
      <p>
        {member.slots.length === 0
          ? "No open times yet."
          : `${member.slots.length} open time(s), next ${formatSlotWeekdayTime(member.slots[0]!, timeZone ?? "UTC")}.`}
      </p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-2)" }} role="group" aria-label="Working days">
        {WEEKDAYS.map((label, day) => (
          <label key={label}>
            <input
              type="checkbox"
              checked={days.includes(day)}
              onChange={(event) => setDays(event.target.checked ? [...days, day] : days.filter((d) => d !== day))}
            />{" "}
            {label}
          </label>
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-2)", marginTop: "var(--space-2)" }}>
        <label>
          From <input type="time" step={900} value={from} onChange={(event) => setFrom(event.target.value)} />
        </label>
        <label>
          To <input type="time" step={900} value={to} onChange={(event) => setTo(event.target.value)} />
        </label>
        <label>
          Weeks ahead{" "}
          <input type="number" min={1} max={8} value={weeks} onChange={(event) => setWeeks(Math.min(8, Math.max(1, Number(event.target.value) || 1)))} />
        </label>
      </div>
      <p className="muted">
        Saving replaces {member.displayName}&apos;s open times with {preview.length} session(s) of {sessionMinutes} minutes. Booked times are kept.
      </p>
      <div style={{ display: "flex", gap: "var(--space-2)" }}>
        <button type="button" className="button-primary" disabled={busy || preview.length === 0} onClick={() => onSaveSlots(preview)}>
          Save hours
        </button>
        <button type="button" className="button-secondary" disabled={busy} onClick={onToggle}>
          {member.isActive ? "Stop taking bookings" : "Take bookings again"}
        </button>
      </div>
    </section>
  );
}
