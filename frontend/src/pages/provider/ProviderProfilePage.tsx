import { useEffect, useMemo, useState } from "react";
import { useSession } from "../../session/SessionProvider";
import { Link, useParams, useSearchParams } from "react-router";

import {
  joinWaitlist,
  replyToReview,
  reportReview,
  saveShop,
  submitShopReport,
  unsaveShop,
  useIsShopSaved,
  useOwnProviderProfile,
  usePublicProviderProfile,
  useVerifiedSessionBookings,
} from "../../api/hooks";
import { ApiError } from "../../api/client";
import { DepositPill } from "../../components/DepositPill";
import { ProviderHeader } from "../../components/ProviderHeader";
import { ReviewList } from "../../components/ReviewList";
import { SlotChip } from "../../components/SlotChip";
import { StaffPicker } from "../../components/StaffPicker";
import { resolveStaffChoice, slotsForChoice, staffQuery } from "../../lib/staff";
import { TryAmount } from "../../components/TryAmount";
import { providerPhotoSrc } from "../../lib/providerPhotos";
import { formatSessionFormat } from "../../lib/sessionFormat";
import { formatSlotDay, groupSlotsByDay } from "../../lib/time";
import { type Session } from "../../wallet";

/** `/providers/:id` -- a public profile, no sign-in required
 * (EXPERIENCE.md: "Discovery, search, profile viewing ... need no
 * sign-in"). No booking action lives here yet (Story 3.4's job) -- picking
 * a slot only ever highlights it locally. */
export function ProviderProfilePage() {
  const { id } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { session } = useSession();
  // The list behind the verified-session count is the shop owner's alone.
  const { data: ownProfile } = useOwnProviderProfile(session);
  const isOwner = ownProfile !== undefined && ownProfile.id === id;
  const verifiedSessionsQuery = useVerifiedSessionBookings(isOwner ? session : undefined);
  const [showVerifiedSessions, setShowVerifiedSessions] = useState(false);
  const { data: savedData, refetch: refetchSaved } = useIsShopSaved(id, session);
  const { data: profile, isLoading, error, refetch: refetchProfile } = usePublicProviderProfile(id, session?.token);
  const [savingState, setSavingState] = useState<"idle" | "saving" | "unsaving">("idle");
  const [saveNotice, setSaveNotice] = useState<string | undefined>();

  const isSaved = savedData?.isSaved ?? false;

  // Issue #361: the tab title carries the shop's name once it is known.
  const shopName = profile?.displayName;
  useEffect(() => {
    if (shopName) document.title = `${shopName} · Pactly`;
  }, [shopName]);

  const [showReportDialog, setShowReportDialog] = useState(false);
  const [reportReason, setReportReason] = useState("");
  const [reportSubmitting, setReportSubmitting] = useState(false);
  const [reportNotice, setReportNotice] = useState<{ text: string; isError: boolean } | undefined>();

  // Waitlist state
  const [showWaitlistDialog, setShowWaitlistDialog] = useState(false);
  const [waitlistDate, setWaitlistDate] = useState<string | undefined>();
  const [waitlistNote, setWaitlistNote] = useState("");
  const [waitlistSubmitting, setWaitlistSubmitting] = useState(false);
  const [waitlistNotice, setWaitlistNotice] = useState<{ text: string; isError: boolean } | undefined>();

  // `?slot=<epochSeconds>` pre-selects that slot when it matches an open
  // one; any other value (unknown, stale, malformed) is silently ignored
  // (the spec's own "Slot pre-selection" row).
  const requestedSlot = searchParams.get("slot");
  // Issue #359: `?staff=<id>` narrows the slots to one member; otherwise any available.
  const staffChoice = resolveStaffChoice(searchParams.get("staff"), profile?.staff);
  const visibleSlots = useMemo(
    () => (profile ? slotsForChoice(profile.slots, profile.staff, staffChoice) : []),
    [profile, staffChoice],
  );
  const selectedSlot = useMemo(() => {
    if (!requestedSlot || !profile) {
      return undefined;
    }
    const parsed = Number(requestedSlot);
    return visibleSlots.includes(parsed) ? parsed : undefined;
  }, [requestedSlot, profile, visibleSlots]);

  function chooseStaff(choice: string): void {
    const next = new URLSearchParams(searchParams);
    if (choice === "any") next.delete("staff");
    else next.set("staff", choice);
    next.delete("slot");
    setSearchParams(next, { replace: true });
  }

  function selectSlot(startsAt: number): void {
    const next = new URLSearchParams(searchParams);
    next.set("slot", String(startsAt));
    setSearchParams(next, { replace: true });
  }

  async function handleSaveToggle(): Promise<void> {
    if (!session || !id) return;

    setSavingState(isSaved ? "unsaving" : "saving");
    setSaveNotice(undefined);

    try {
      if (isSaved) {
        await unsaveShop(id, session.token);
        setSaveNotice("Removed from saved shops");
      } else {
        await saveShop(id, session.token);
        setSaveNotice("Saved!");
      }
      await refetchSaved();
      setTimeout(() => setSaveNotice(undefined), 2000);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === "SHOP_NOT_APPROVED") {
          setSaveNotice("This shop is not taking bookings");
        } else {
          setSaveNotice("Something went wrong");
        }
      } else {
        setSaveNotice("Connection dropped. Try again.");
      }
    } finally {
      setSavingState("idle");
    }
  }

  async function handleReportSubmit(): Promise<void> {
    if (!session || !id) return;
    
    setReportSubmitting(true);
    setReportNotice(undefined);
    
    try {
      await submitShopReport(id, reportReason, session);
      setReportNotice({ text: "Report submitted. Admins will review it.", isError: false });
      setReportReason("");
      setTimeout(() => {
        setShowReportDialog(false);
        setReportNotice(undefined);
      }, 2000);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === "RATE_LIMIT") {
          setReportNotice({ text: "You've already reported this shop recently. Try again later.", isError: true });
        } else if (err.code === "INVALID_REASON") {
          setReportNotice({ text: "Report reason cannot be empty and must be 500 characters or less.", isError: true });
        } else if (err.code === "SHOP_NOT_FOUND") {
          setReportNotice({ text: "This shop is no longer available.", isError: true });
        } else {
          setReportNotice({ text: "Something went wrong. Try again.", isError: true });
        }
      } else {
        setReportNotice({ text: "Connection dropped. Try again.", isError: true });
      }
    } finally {
      setReportSubmitting(false);
    }
  }

  async function handleWaitlistSubmit(): Promise<void> {
    if (!session || !id || !waitlistDate) return;
    
    setWaitlistSubmitting(true);
    setWaitlistNotice(undefined);
    
    try {
      await joinWaitlist(id, waitlistDate, waitlistNote.trim() || undefined, session);
      setWaitlistNotice({ text: "You've been added to the waitlist. The shop will see your request.", isError: false });
      setWaitlistNote("");
      setTimeout(() => {
        setShowWaitlistDialog(false);
        setWaitlistNotice(undefined);
      }, 2000);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === "ALREADY_WAITLISTED") {
          setWaitlistNotice({ text: "You're already on the waitlist for this date.", isError: true });
        } else if (err.code === "SLOTS_AVAILABLE") {
          setWaitlistNotice({ text: "This date now has open slots. Please book one instead.", isError: true });
        } else if (err.code === "INVALID_DATE") {
          setWaitlistNotice({ text: "Invalid date format.", isError: true });
        } else if (err.code === "INVALID_NOTE") {
          setWaitlistNotice({ text: "Note must be 300 characters or less.", isError: true });
        } else if (err.code === "PROVIDER_NOT_FOUND") {
          setWaitlistNotice({ text: "This shop is no longer available.", isError: true });
        } else {
          setWaitlistNotice({ text: "Something went wrong. Try again.", isError: true });
        }
      } else {
        setWaitlistNotice({ text: "Connection dropped. Try again.", isError: true });
      }
    } finally {
      setWaitlistSubmitting(false);
    }
  }

  function openWaitlistDialog(date: string): void {
    setWaitlistDate(date);
    setShowWaitlistDialog(true);
  }

  if (isLoading) {
    return (
      <div className="page">
        <p>Loading this provider…</p>
      </div>
    );
  }

  if (error) {
    const notFound = error instanceof ApiError && error.code === "PROVIDER_NOT_FOUND";
    return (
      <div className="page">
        <div className="banner banner--alert">
          <p>{notFound ? "This provider isn't available." : "Connection dropped. Try again."}</p>
        </div>
        <p>
          <Link to="/discover">Back to Discover</Link>
        </p>
      </div>
    );
  }

  if (!profile) {
    return null;
  }

  const dayGroups = groupSlotsByDay(visibleSlots, profile.timezone);
  
  const canSave = session && profile.isApproved;
  const canReport = session && profile.isApproved;
  const canWaitlist = session && profile.isApproved && !profile.bookingsPaused;

  return (
    <div className="page">
      <ProviderHeader
        displayName={profile.displayName}
        title={profile.title}
        location={profile.location}
        categoryName={profile.category.name}
        isApproved={profile.isApproved}
        verifiedSessionCount={profile.verifiedSessionCount}
        providerCancellationCount={profile.providerCancellationCount}
        photoSrc={providerPhotoSrc(profile.id)}
      />

      {isOwner && (
        <button
          type="button"
          className="button-ghost"
          style={{ marginTop: "var(--space-4)" }}
          onClick={() => setShowVerifiedSessions(true)}
        >
          See verified sessions
        </button>
      )}

      {profile.bookingsPaused && (
        <div className="banner banner--notice" style={{ marginTop: "var(--space-4)" }}>
          <p>This shop has paused new bookings.</p>
        </div>
      )}

      {canSave && (
        <div style={{ marginTop: "var(--space-4)", display: "flex", alignItems: "center", gap: "var(--space-3)" }}>
          <button
            type="button"
            className="button-secondary"
            onClick={handleSaveToggle}
            disabled={savingState !== "idle"}
            style={{ fontSize: "var(--text-14)" }}
          >
            {savingState === "saving" && "Saving..."}
            {savingState === "unsaving" && "Removing..."}
            {savingState === "idle" && (isSaved ? "★ Saved" : "☆ Save shop")}
          </button>
          {saveNotice && <span style={{ fontSize: "var(--text-14)", color: "var(--color-text-secondary)" }}>{saveNotice}</span>}
        </div>
      )}

      {canReport && (
        <div style={{ marginTop: "var(--space-4)" }}>
          <button
            type="button"
            className="button-secondary"
            onClick={() => setShowReportDialog(true)}
            style={{ fontSize: "var(--text-14)" }}
          >
            Report this shop
          </button>
        </div>
      )}

      <div className="card" style={{ marginTop: "var(--space-6)" }}>
        {profile.bio && (
          <div style={{ marginBottom: "var(--space-5)" }}>
            <h2 style={{ fontSize: "var(--text-18)" }}>About this shop</h2>
            <p>{profile.bio}</p>
          </div>
        )}
        {profile.noticeText && (
          <div style={{ marginBottom: "var(--space-5)" }}>
            <p style={{ fontSize: "var(--text-14)", color: "var(--color-text-primary)" }}>{profile.noticeText}</p>
            {profile.noticeEndDate && (
              <p style={{ fontSize: "var(--text-12)", color: "var(--color-text-secondary)" }}>Expires: {new Date(profile.noticeEndDate * 1000).toLocaleDateString()}</p>
            )}
          </div>
        )}
        {profile.languages.length > 0 && (
          <p style={{ marginBottom: "var(--space-5)" }}>Languages: {profile.languages.join(", ")}</p>
        )}
        <div className="price-row">
          <TryAmount amount={profile.price.amount} className="price-row__amount" />
          <span className="price-row__meta">
            {formatSessionFormat(profile.sessionFormat)} · {profile.sessionLengthMinutes} min
          </span>
        </div>

        <div style={{ marginTop: "var(--space-4)" }}>
          <DepositPill
            amount={profile.deposit.amount}
            depositRateBps={profile.depositRateBps}
            cancellationWindowHours={profile.cancellationWindowHours}
          />
        </div>

        {!profile.bookingsPaused && profile.staff && profile.staff.length > 0 && (
          <StaffPicker staff={profile.staff} choice={staffChoice} onChoose={chooseStaff} />
        )}

        {!profile.bookingsPaused && (
          <div style={{ marginTop: "var(--space-6)" }}>
            <h2 id="upcoming-slots-heading" style={{ fontSize: "var(--text-18)" }}>
              Upcoming slots · {profile.timezone}
            </h2>
            {dayGroups.length === 0 ? (
              <p className="banner">No open slots in the next 30 days. Check back soon.</p>
            ) : (
              <div role="region" aria-labelledby="upcoming-slots-heading">
                {dayGroups.map((group, index) => {
                  const headingId = `slot-day-${group.dateISO}-${index}`;
                  return (
                    <section className="slot-day" key={`${group.dateISO}-${index}`} aria-labelledby={headingId}>
                      <h3 id={headingId} className="slot-day__label" aria-label={group.dayAriaLabel}>
                        {group.dayLabel}
                      </h3>
                      <ul className="slot-day__chips" role="list">
                        {group.slots.map((startsAt) => (
                          <li key={startsAt}>
                            <SlotChip
                              startsAt={startsAt}
                              selected={startsAt === selectedSlot}
                              onSelect={selectSlot}
                              timeZone={profile.timezone}
                            />
                          </li>
                        ))}
                        {group.slots.length === 0 && canWaitlist && (
                          <li>
                            <button
                              type="button"
                              className="button-secondary"
                              style={{ fontSize: "var(--text-14)" }}
                              onClick={() => openWaitlistDialog(group.dateISO)}
                            >
                              Join waitlist
                            </button>
                          </li>
                        )}
                      </ul>
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div style={{ marginTop: "var(--space-6)" }}>
          <ReviewList
            reviews={profile.reviews}
            summary={profile.reviewSummary}
            canReply={Boolean(session) && profile.viewerIsOwner === true}
            canReport={Boolean(session) && profile.viewerIsOwner !== true}
            onReply={async (reviewId, text) => {
              if (!session) return;
              await replyToReview(reviewId, text, session);
              await refetchProfile();
            }}
            onReport={async (reviewId, reason) => {
              if (!session) return;
              try {
                await reportReview(reviewId, reason, session);
              } catch (failure) {
                if (failure instanceof ApiError && failure.code === "REPORT_EXISTS") {
                  throw new Error("You have already reported this review.");
                }
                throw failure;
              }
            }}
          />
        </div>

        {!profile.bookingsPaused && selectedSlot !== undefined && (
          <div style={{ marginTop: "var(--space-6)" }}>
            <Link to={`/book/${profile.id}?slot=${selectedSlot}${staffQuery(staffChoice)}`} className="button-primary" style={{ textDecoration: "none" }}>
              Continue
            </Link>
          </div>
        )}
      </div>

      {showReportDialog && (
        <div className="modal-overlay" onClick={() => setShowReportDialog(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ marginBottom: "var(--space-4)" }}>Report this shop</h2>
            <p style={{ marginBottom: "var(--space-4)", color: "var(--color-text-secondary)" }}>
              Tell admins why this listing should be reviewed. This is not a dispute on a booking.
            </p>
            
            {reportNotice && (
              <div className={reportNotice.isError ? "banner banner--alert" : "banner"} style={{ marginBottom: "var(--space-4)" }}>
                <p>{reportNotice.text}</p>
              </div>
            )}
            
            <textarea
              value={reportReason}
              onChange={(e) => setReportReason(e.target.value)}
              placeholder="Describe the issue (max 500 characters)"
              maxLength={500}
              rows={5}
              style={{
                width: "100%",
                padding: "var(--space-3)",
                fontSize: "var(--text-16)",
                fontFamily: "inherit",
                border: "1px solid var(--color-border)",
                borderRadius: "var(--radius-2)",
                marginBottom: "var(--space-2)",
              }}
              disabled={reportSubmitting}
            />
            
            <p style={{ fontSize: "var(--text-14)", color: "var(--color-text-secondary)", marginBottom: "var(--space-4)" }}>
              {reportReason.length}/500 characters
            </p>
            
            <div style={{ display: "flex", gap: "var(--space-3)" }}>
              <button
                type="button"
                className="button-primary"
                onClick={handleReportSubmit}
                disabled={reportSubmitting || reportReason.trim().length === 0}
              >
                {reportSubmitting ? "Submitting…" : "Submit report"}
              </button>
              <button
                type="button"
                className="button-secondary"
                onClick={() => {
                  setShowReportDialog(false);
                  setReportNotice(undefined);
                }}
                disabled={reportSubmitting}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {showVerifiedSessions && verifiedSessionsQuery.data && (
        <div className="modal-overlay" onClick={() => setShowVerifiedSessions(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ marginTop: 0 }}>Verified sessions</h2>
            <p style={{ color: "var(--color-text-secondary)" }}>
              The released bookings behind the count. A returned or disputed booking is never in this list.
            </p>
            <ul className="review-list">
              {verifiedSessionsQuery.data.bookings.map((booking) => (
                <li key={booking.id} className="review-list__item">
                  <Link to={`/panel/bookings#booking-${booking.id}`}>
                    {booking.slotStartsAt !== null ? formatSlotDay(booking.slotStartsAt) : "No appointment time"}
                  </Link>{" · "}
                  <TryAmount amount={booking.deposit.amount} />
                </li>
              ))}
            </ul>
            <button type="button" className="button-secondary" onClick={() => setShowVerifiedSessions(false)}>
              Close
            </button>
          </div>
        </div>
      )}

      {showWaitlistDialog && waitlistDate && (
        <div className="modal-overlay" onClick={() => setShowWaitlistDialog(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ marginBottom: "var(--space-4)" }}>Join waitlist for {waitlistDate}</h2>
            <p style={{ marginBottom: "var(--space-4)", color: "var(--color-text-secondary)" }}>
              This date has no open slots. Add yourself to the waitlist and the shop will see your request.
            </p>
            
            {waitlistNotice && (
              <div className={waitlistNotice.isError ? "banner banner--alert" : "banner"} style={{ marginBottom: "var(--space-4)" }}>
                <p>{waitlistNotice.text}</p>
              </div>
            )}
            
            <textarea
              value={waitlistNote}
              onChange={(e) => setWaitlistNote(e.target.value)}
              placeholder="Optional note for the shop (max 300 characters)"
              maxLength={300}
              rows={4}
              style={{
                width: "100%",
                padding: "var(--space-3)",
                fontSize: "var(--text-16)",
                fontFamily: "inherit",
                border: "1px solid var(--color-border)",
                borderRadius: "var(--radius-2)",
                marginBottom: "var(--space-2)",
              }}
              disabled={waitlistSubmitting}
            />
            
            <p style={{ fontSize: "var(--text-14)", color: "var(--color-text-secondary)", marginBottom: "var(--space-4)" }}>
              {waitlistNote.length}/300 characters
            </p>
            
            <div style={{ display: "flex", gap: "var(--space-3)" }}>
              <button
                type="button"
                className="button-primary"
                onClick={handleWaitlistSubmit}
                disabled={waitlistSubmitting}
              >
                {waitlistSubmitting ? "Adding…" : "Join waitlist"}
              </button>
              <button
                type="button"
                className="button-secondary"
                onClick={() => {
                  setShowWaitlistDialog(false);
                  setWaitlistNotice(undefined);
                }}
                disabled={waitlistSubmitting}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
