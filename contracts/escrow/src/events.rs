//! The single place the escrow contract's event shapes are defined.
//!
//! Events are the only way the rest of the system learns that money moved, so
//! their names and payloads are a public contract: Epic 2's event worker reads
//! them. Money and administrator changes publish named events here rather than
//! ad hoc topics at call sites.
//!
//! The name is the reason; the state is the destination. `released` and
//! `forfeited` both end with the professional holding the deposit and the
//! record reading [`crate::types::BookingState::Released`], and `refunded` and
//! `cancelled` both end with the client made whole and the record reading
//! `Refunded` — but Story 4.3's verified-session counter increments on
//! `released` alone and a provider's cancellation count on `cancelled` alone,
//! so a consumer that collapsed them would count a no-show as a held session.
//!
//! Wire shape for schema [`SCHEMA_V1`]: topics are `(name, "v1", booking_id)`
//! and the data is a map of `amount`, `state`, `client`, `professional`,
//! `token` and `timestamp`; `locked` also carries `payer`, the account the
//! deposit was pulled from. The event name stays the first topic so existing
//! consumers that filter on it keep matching; the version topic is what lets
//! the previous `(name, booking_id)` + bare `amount` layout and this one
//! coexist on chain. `timestamp` is the booking's `cancel_deadline` on
//! `locked` and the ledger timestamp of the settlement on every other event.
//!
//! The events are declared with `#[contractevent]` rather than a raw
//! `env.events().publish(..)` call, which soroban-sdk 27 deprecates. The bytes
//! on the wire are the same — `test.rs` asserts the exact topic tuple and data
//! against the shape this module promises.

use soroban_sdk::{contractevent, Address, Env};

use crate::types::{Booking, BookingId, BookingState};

/// Schema version published as the second static topic of every money event.
///
/// The previous layout had no version topic. Decoders treat a missing version
/// as that older layout and skip any version they do not recognise.
pub const SCHEMA_V1: &str = "v1";

#[contractevent(topics = ["admin_proposed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminProposed {
    #[topic]
    pub admin: Address,
    pub new_admin: Address,
}

#[contractevent(topics = ["admin_accepted"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminAccepted {
    #[topic]
    pub old_admin: Address,
    pub new_admin: Address,
}

#[contractevent(topics = ["admin_cancelled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminCancelled {
    #[topic]
    pub admin: Address,
    pub proposed_admin: Address,
}

#[contractevent(topics = ["pause_changed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseChanged {
    #[topic]
    pub admin: Address,
    pub paused: bool,
}

/// A deposit is now held by the contract.
///
/// Emitted by `create_booking` only after the transfer into the contract
/// address succeeded, so the event's existence means the money really moved.
///
/// Topics: `("locked", "v1", booking_id)`. Data: structured payload, which
/// names both the client and the payer.
#[contractevent(topics = ["locked", "v1"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Locked {
    /// The booking whose deposit was locked.
    #[topic]
    pub booking_id: BookingId,
    /// Deposit amount in the token's smallest unit.
    pub amount: i128,
    /// Resulting booking state after the lock.
    pub state: BookingState,
    /// The account that owns the booking.
    pub client: Address,
    /// The account the deposit was pulled from.
    pub payer: Address,
    /// Address that receives the deposit on release or no-show.
    pub professional: Address,
    /// Token contract the deposit is denominated in.
    pub token: Address,
    /// Booking `cancel_deadline`, UTC epoch seconds.
    pub timestamp: u64,
}

/// A deposit has left the contract for the professional, the session held.
///
/// Emitted by `release` and by nothing else, only after the transfer out of the
/// contract address succeeded, so the event's existence means the money really
/// moved. Its wire shape is [`Locked`]'s, so the event worker handles both
/// symmetrically.
///
/// A deposit that reaches the professional because the client cancelled late or
/// never appeared emits [`Forfeited`] instead: only `released` means the client
/// confirmed the session, and Story 4.3's verified-session counter is derived
/// from that difference.
///
/// Topics: `("released", "v1", booking_id)`. Data: structured payload.
#[contractevent(topics = ["released", "v1"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Released {
    /// The booking whose deposit was paid out.
    #[topic]
    pub booking_id: BookingId,
    /// Amount paid to the professional, in the token's smallest unit.
    pub amount: i128,
    /// Resulting booking state after the release.
    pub state: BookingState,
    /// Address that paid the deposit.
    pub client: Address,
    /// Address that received the deposit.
    pub professional: Address,
    /// Token contract the deposit is denominated in.
    pub token: Address,
    /// Ledger timestamp of the release, UTC epoch seconds.
    pub timestamp: u64,
}

/// A deposit has gone back to the client, who cancelled inside their window.
///
/// Emitted by `cancel_by_client` when the call landed on or before the booking's
/// `cancel_deadline`, and only after the transfer out of the contract address
/// succeeded. The record becomes [`crate::types::BookingState::Refunded`].
///
/// [`Cancelled`] is its sibling for the same destination with a different
/// reason: there the professional called the session off, and only that counts
/// against the professional.
///
/// Topics: `("refunded", "v1", booking_id)`. Data: structured payload.
#[contractevent(topics = ["refunded", "v1"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Refunded {
    /// The booking whose deposit was returned.
    #[topic]
    pub booking_id: BookingId,
    /// Amount returned to the client, in the token's smallest unit.
    pub amount: i128,
    /// Resulting booking state after the refund.
    pub state: BookingState,
    /// Address that received the refund.
    pub client: Address,
    /// Address that would have received the deposit on release.
    pub professional: Address,
    /// Token contract the deposit is denominated in.
    pub token: Address,
    /// Ledger timestamp of the refund, UTC epoch seconds.
    pub timestamp: u64,
}

/// A deposit has gone back to the client because the professional cancelled.
///
/// Emitted by `cancel_by_professional`, whatever the ledger clock says, and only
/// after the transfer out of the contract address succeeded. The record becomes
/// [`crate::types::BookingState::Refunded`], exactly as for [`Refunded`] — the
/// destination is the same and the reason is not. A provider's cancellation
/// count is derived from this name alone, so it must never be emitted for a
/// cancellation the client initiated.
///
/// Topics: `("cancelled", "v1", booking_id)`. Data: structured payload.
#[contractevent(topics = ["cancelled", "v1"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Cancelled {
    /// The booking the professional cancelled.
    #[topic]
    pub booking_id: BookingId,
    /// Amount returned to the client, in the token's smallest unit.
    pub amount: i128,
    /// Resulting booking state after the cancellation.
    pub state: BookingState,
    /// Address that received the refund.
    pub client: Address,
    /// Address that cancelled the booking.
    pub professional: Address,
    /// Token contract the deposit is denominated in.
    pub token: Address,
    /// Ledger timestamp of the cancellation, UTC epoch seconds.
    pub timestamp: u64,
}

/// A deposit has gone to the professional for a session that did not happen.
///
/// Emitted by `cancel_by_client` past the deadline and by `claim_no_show`, and
/// only after the transfer out of the contract address succeeded. One name for
/// one outcome: whether the client admits the late cancellation or the
/// professional claims the silence, the deposit is forfeit the same way, so the
/// event worker never has to reconcile two names for the same fact.
///
/// The record becomes [`crate::types::BookingState::Released`], because that is
/// where the money went — but the event is deliberately *not* [`Released`], or a
/// no-show would count as a session the professional held.
///
/// Topics: `("forfeited", "v1", booking_id)`. Data: structured payload.
#[contractevent(topics = ["forfeited", "v1"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Forfeited {
    /// The booking whose deposit was forfeited.
    #[topic]
    pub booking_id: BookingId,
    /// Amount forfeited to the professional, in the token's smallest unit.
    pub amount: i128,
    /// Resulting booking state after the forfeit.
    pub state: BookingState,
    /// Address that paid the deposit.
    pub client: Address,
    /// Address that received the forfeited deposit.
    pub professional: Address,
    /// Token contract the deposit is denominated in.
    pub token: Address,
    /// Ledger timestamp of the forfeit, UTC epoch seconds.
    pub timestamp: u64,
}

/// Publish a `locked` event for `booking` after the deposit has been stored.
pub fn publish_locked(env: &Env, booking_id: BookingId, booking: &Booking) {
    Locked {
        booking_id,
        amount: booking.amount,
        state: booking.state,
        client: booking.client.clone(),
        payer: booking.payer.clone(),
        professional: booking.professional.clone(),
        token: booking.token.clone(),
        timestamp: booking.cancel_deadline,
    }
    .publish(env);
}

/// Publish a `released` event for `booking` after the deposit has left custody.
pub fn publish_released(env: &Env, booking_id: BookingId, booking: &Booking) {
    Released {
        booking_id,
        amount: booking.amount,
        state: booking.state,
        client: booking.client.clone(),
        professional: booking.professional.clone(),
        token: booking.token.clone(),
        timestamp: env.ledger().timestamp(),
    }
    .publish(env);
}

/// Publish a `refunded` event for `booking` after the deposit has left custody.
pub fn publish_refunded(env: &Env, booking_id: BookingId, booking: &Booking) {
    Refunded {
        booking_id,
        amount: booking.amount,
        state: booking.state,
        client: booking.client.clone(),
        professional: booking.professional.clone(),
        token: booking.token.clone(),
        timestamp: env.ledger().timestamp(),
    }
    .publish(env);
}

/// Publish a `cancelled` event for `booking` after the deposit has left custody.
pub fn publish_cancelled(env: &Env, booking_id: BookingId, booking: &Booking) {
    Cancelled {
        booking_id,
        amount: booking.amount,
        state: booking.state,
        client: booking.client.clone(),
        professional: booking.professional.clone(),
        token: booking.token.clone(),
        timestamp: env.ledger().timestamp(),
    }
    .publish(env);
}

/// Publish a `forfeited` event for `booking` after the deposit has left custody.
pub fn publish_forfeited(env: &Env, booking_id: BookingId, booking: &Booking) {
    Forfeited {
        booking_id,
        amount: booking.amount,
        state: booking.state,
        client: booking.client.clone(),
        professional: booking.professional.clone(),
        token: booking.token.clone(),
        timestamp: env.ledger().timestamp(),
    }
    .publish(env);
}

/// A locked booking has moved to a new cancellation deadline and appointment.
///
/// Emitted by `reschedule` after the stored timestamps change. No money moves,
/// so the payload carries the old and new times rather than an amount: a
/// consumer that only watched `cancel_deadline` on the previous `locked` event
/// would otherwise keep enforcing the slot the booking just left.
///
/// Topics: `("rescheduled", booking_id)`. Data: map of the four timestamps.
#[contractevent(topics = ["rescheduled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rescheduled {
    /// The booking that moved.
    #[topic]
    pub booking_id: BookingId,
    /// `cancel_deadline` before this call, in UTC epoch seconds.
    pub old_cancel_deadline: u64,
    /// `cancel_deadline` after this call, in UTC epoch seconds.
    pub new_cancel_deadline: u64,
    /// `appointment_at` before this call, in UTC epoch seconds. Zero when the
    /// booking had never been moved.
    pub old_appointment_at: u64,
    /// `appointment_at` after this call, in UTC epoch seconds.
    pub new_appointment_at: u64,
}

/// A booking's deposit was frozen at the request of one of its parties.
#[contractevent(topics = ["dispute_opened"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeOpened {
    #[topic]
    pub booking_id: BookingId,
    pub amount: i128,
}

/// The opener lifted the freeze; the deposit remains locked.
#[contractevent(topics = ["dispute_withdrawn"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeWithdrawn {
    #[topic]
    pub booking_id: BookingId,
    pub amount: i128,
}

/// The admin distributed the disputed deposit to the booking parties.
#[contractevent(topics = ["dispute_resolved"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeResolved {
    #[topic]
    pub booking_id: BookingId,
    /// Amount paid to the professional; zero denotes a full client refund.
    pub to_professional: i128,
}
