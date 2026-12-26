import { useEffect, useState } from "react";
import { Link } from "react-router";
import { WrenchIcon } from "@phosphor-icons/react";

import { ApiError } from "../../api/client";
import {
  adminAcknowledgeAnomaly,
  adminRecheckSubmission,
  adminReconcileBooking,
  adminReleaseHold,
  useAdminOperations,
} from "../../api/hooks";
import type { AdminOperationsEntry, AdminOperationsResponse } from "../../api/types";
import { PageMasthead } from "../../components/PageMasthead";
import { SignInPanel } from "../../components/SignInPanel";
import { shortenStellarId } from "../../lib/stellar";
import { formatSlotDay, formatSlotTime } from "../../lib/time";
import { OPERATION_CAUSE_LABELS, timelineForEntry, type OperationCause } from "../../lib/adminOperations";
import { getSession, signOut, type Session } from "../../wallet";

function formatTime(seconds: number | null | undefined): string {
  if (!seconds) return "—";
  return new Date(seconds * 1000).toISOString().replace("T", " ").slice(0, 19);
}

function OperationsEntryRow({
  entry,
  session,
  onChanged,
}: {
  entry: AdminOperationsEntry;
  session: Session;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [note, setNote] = useState("");

  async function run(action: string, fn: () => Promise<unknown>): Promise<void> {
    setBusy(action);
    setError(undefined);
    try {
      await fn();
      onChanged();
    } catch (caught) {
      if (caught instanceof ApiError) {
        setError(caught.message);
      } else {
        setError("That action failed. Try again.");
      }
    } finally {
      setBusy(undefined);
    }
  }

  const timeline = timelineForEntry(entry as never);

  return (
    <article className="booking-card">
      <header className="booking-card__header">
        <div>
          <p className="booking-card__heading">{entry.shop?.displayName || entry.providerProfileId}</p>
          <p className="booking-card__subheading">Booking {shortenStellarId(entry.bookingId)}</p>
        </div>
        <p className="booking-card__subheading">
          {entry.slotStartsAt !== null ? `${formatSlotDay(entry.slotStartsAt)} · ${formatSlotTime(entry.slotStartsAt)}` : "No slot on record"}
        </p>
      </header>
      <dl className="booking-card__amounts">
        <div className="booking-card__amount-row">
          <dt>Escrow state</dt>
          <dd>{entry.escrowState ?? "no lock"}</dd>
        </div>
        <div className="booking-card__amount-row">
          <dt>Balance state</dt>
          <dd>{entry.balanceState}</dd>
        </div>
        <div className="booking-card__amount-row">
          <dt>Last reconciled</dt>
          <dd className="tabular-nums">{formatTime(entry.lastReconciledAt)}</dd>
        </div>
        <div className="booking-card__amount-row">
          <dt>Client</dt>
          <dd>{shortenStellarId(entry.clientWalletAddress)}</dd>
        </div>
      </dl>
      {entry.reason && (
        <p className="booking-card__notice booking-card__notice--alert">Anomaly: {entry.reason}</p>
      )}
      <details>
        <summary>Timeline</summary>
        <ul>
          {timeline.map((event, index) => (
            <li key={`${event.type}-${index}`}>
              {formatTime(event.at)} — {event.label}
              {event.txHash ? ` — tx ${shortenStellarId(event.txHash)}` : ""}
            </li>
          ))}
        </ul>
      </details>
      <div className="booking-card__actions">
        <button
          type="button"
          className="button-ghost"
          disabled={Boolean(busy)}
          onClick={() => void run("reconcile", () => adminReconcileBooking(entry.bookingId, session))}
        >
          {busy === "reconcile" ? "Reconciling…" : "Reconcile now"}
        </button>
        <button
          type="button"
          className="button-ghost"
          disabled={Boolean(busy)}
          onClick={() => void run("recheck", () => adminRecheckSubmission(entry.bookingId, session))}
        >
          {busy === "recheck" ? "Checking…" : "Re-check submission"}
        </button>
        {entry.escrowState === null && (
          <button
            type="button"
            className="button-ghost"
            disabled={Boolean(busy)}
            onClick={() => void run("release", () => adminReleaseHold(entry.bookingId, session))}
          >
            {busy === "release" ? "Releasing…" : "Release hold"}
          </button>
        )}
      </div>
      {entry.anomalyId && (
        <div className="field">
          <label htmlFor={`ack-${entry.anomalyId}`}>Anomaly note</label>
          <input
            id={`ack-${entry.anomalyId}`}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Why is this anomaly acceptable?"
          />
          <button
            type="button"
            className="button-ghost"
            disabled={Boolean(busy) || note.trim().length === 0}
            onClick={() => void run("ack", () => adminAcknowledgeAnomaly(entry.anomalyId!, session, note.trim()))}
          >
            {busy === "ack" ? "Saving…" : "Acknowledge anomaly"}
          </button>
        </div>
      )}
      {error && (
        <p className="booking-card__notice booking-card__notice--alert" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}

export function OperationsPage() {
  const [session, setSession] = useState<Session | undefined>(() => getSession());
  const [sessionExpired, setSessionExpired] = useState(false);
  const [cause, setCause] = useState<string>("");
  const [shop, setShop] = useState("");
  const [shopApplied, setShopApplied] = useState("");
  const [page, setPage] = useState(1);
  const query = useAdminOperations(session, {
    cause: cause || undefined,
    shop: shopApplied || undefined,
    page,
  });

  function handleSignedIn(next: Session): void {
    setSession(next);
    setSessionExpired(false);
  }

  function handleSignOut(): void {
    signOut();
    setSession(undefined);
  }

  const unauthorized =
    query.error instanceof ApiError && (query.error.status === 401 || query.error.code === "session_expired");
  useEffect(() => {
    if (unauthorized) {
      signOut();
      setSession(undefined);
      setSessionExpired(true);
    }
  }, [unauthorized]);

  const masthead = (
    <PageMasthead
      eyebrow="Pactly admin"
      icon={<WrenchIcon size={14} weight="bold" aria-hidden="true" />}
      title="Operations"
      lede="Bookings that need attention: stuck submissions, anomalies, stale reconciliation, unlocked transfers and slot conflicts."
      actions={
        session ? (
          <>
            <Link to="/admin/resolutions">Resolutions</Link>
            <Link to="/admin/applications">Applications</Link>
            <button type="button" className="button-ghost" onClick={handleSignOut}>
              Sign out
            </button>
          </>
        ) : undefined
      }
    />
  );

  if (!session) {
    return (
      <div className="page">
        {masthead}
        {sessionExpired && (
          <div className="banner banner--alert" role="alert">
            <p>Your session ended. Sign in again to continue.</p>
          </div>
        )}
        <SignInPanel
          onSignedIn={handleSignedIn}
          onRateLimited={(waitMs) => {
            void waitMs;
          }}
        />
      </div>
    );
  }

  const data = query.data as AdminOperationsResponse | undefined;

  return (
    <div className="page">
      {masthead}
      <div className="field">
        <label htmlFor="operations-cause">Cause</label>
        <select
          id="operations-cause"
          value={cause}
          onChange={(event) => {
            setCause(event.target.value);
            setPage(1);
          }}
        >
          <option value="">All causes</option>
          {(Object.keys(OPERATION_CAUSE_LABELS) as OperationCause[]).map((key) => (
            <option key={key} value={key}>
              {OPERATION_CAUSE_LABELS[key]}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="operations-shop">Shop</label>
        <input
          id="operations-shop"
          value={shop}
          onChange={(event) => setShop(event.target.value)}
          placeholder="Shop id or name"
        />
        <button
          type="button"
          className="button-ghost"
          onClick={() => {
            setShopApplied(shop.trim());
            setPage(1);
          }}
        >
          Filter by shop
        </button>
      </div>

      {data && (
        <section>
          <h2>Background jobs</h2>
          {data.jobs.length === 0 ? (
            <p>No job has run in this process yet.</p>
          ) : (
            <ul>
              {data.jobs.map((job) => (
                <li key={job.name}>
                  {job.name}: {job.lastOutcome ?? "unknown"} at {formatTime(job.lastRunAt ? job.lastRunAt / 1000 : null)}
                </li>
              ))}
            </ul>
          )}
          <p>
            Fee payer: {data.feePayer.address ? shortenStellarId(data.feePayer.address) : "not configured"}
            {data.feePayer.balance ? ` — balance ${data.feePayer.balance}` : ""}
          </p>
        </section>
      )}

      {query.isLoading && <p>Loading operations…</p>}
      {query.error && !(query.error instanceof ApiError && query.error.status === 404) && (
        <div className="banner banner--alert" role="alert">
          <p>Could not load operations. Try again.</p>
        </div>
      )}
      {query.error instanceof ApiError && query.error.status === 404 && (
        <p>This wallet is not a Pactly admin.</p>
      )}

      {(data?.groups ?? []).map((group) => (
        <section key={group.cause}>
          <h2>
            {OPERATION_CAUSE_LABELS[group.cause as OperationCause] ?? group.cause} ({group.total})
          </h2>
          {group.entries.length === 0 ? (
            <p>Nothing here.</p>
          ) : (
            group.entries.map((entry) => (
              <OperationsEntryRow
                key={`${group.cause}-${entry.bookingId}`}
                entry={entry}
                session={session}
                onChanged={() => void query.refetch()}
              />
            ))
          )}
        </section>
      ))}

      {data && (
        <div className="booking-card__actions">
          <button type="button" className="button-ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            Previous page
          </button>
          <span>
            Page {data.page} of {Math.max(1, Math.ceil((data.total || 1) / data.pageSize))}
          </span>
          <button
            type="button"
            className="button-ghost"
            disabled={page * data.pageSize >= data.total}
            onClick={() => setPage(page + 1)}
          >
            Next page
          </button>
        </div>
      )}
    </div>
  );
}
