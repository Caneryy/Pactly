//! On-chain data model for the escrow contract.
//!
//! Story 1.2 defines these shapes once; Stories 1.3 to 1.5 import them and must
//! not redefine any field, unit or variant.

use soroban_sdk::{contracttype, Address, BytesN};

/// Where a booking's deposit stands.
///
/// `Locked` is the only state a booking is created in. `Disputed` freezes its
/// deposit until withdrawal or admin resolution. `Released` and
/// `Refunded` are terminal: once a booking reaches either one, no further
/// transition is legal.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BookingState {
    /// The deposit is held by the contract.
    Locked = 0,
    /// The deposit was transferred to the professional.
    Released = 1,
    /// The deposit was returned to the client.
    Refunded = 2,
    /// The deposit is frozen until the opener withdraws or the admin resolves it.
    Disputed = 3,
}

/// A single escrowed booking.
///
/// Field order and units are fixed by the epic context:
/// - `amount` is in the asset's smallest unit (7 decimals for USDC); nothing in
///   this layer formats or converts currency.
/// - `cancel_deadline` is UTC epoch seconds, the same unit as the ledger
///   timestamp it is compared against.
/// - The booking id is supplied by the caller as `BytesN<16>` (an off-chain
///   ULID) and is the storage key, so it is not repeated inside the record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Booking {
    /// Receives the deposit when the booking is released or the client is a no-show.
    pub professional: Address,
    /// Owns the booking: may release it or cancel it. Distinct from `payer`
    /// when the deposit was funded from another account.
    pub client: Address,
    /// Address of the token contract the deposit is denominated in.
    pub token: Address,
    /// Deposit amount in the token's smallest unit.
    pub amount: i128,
    /// UTC epoch seconds; before it the client may cancel for a refund.
    pub cancel_deadline: u64,
    /// UTC epoch seconds of the booked session. Zero until a reschedule
    /// records one: `create_booking` still takes only `cancel_deadline`, so
    /// an unmoved booking keeps the original no-show rule.
    pub appointment_at: u64,
    /// How many times this booking has been moved through `reschedule`.
    pub reschedule_count: u32,
    /// Current state of the deposit.
    pub state: BookingState,
    /// The party who last opened a dispute, if any, retained for audit.
    pub dispute_opener: Option<Address>,
    /// Ledger timestamp at which the last dispute was opened.
    pub disputed_at: Option<u64>,
    /// Account the deposit was pulled from. Equal to `client` on bookings
    /// stored before this field existed.
    pub payer: Address,
    /// Account a refund is paid to. Defaults to `payer` at creation.
    pub refund_to: Address,
}

/// The layout `Booking` had before `payer` and `refund_to` were stored.
///
/// `storage::get_booking` uses this only to decode entries written in that
/// earlier layout. New writes always use [`Booking`].
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct BookingV0 {
    pub professional: Address,
    pub client: Address,
    pub token: Address,
    pub amount: i128,
    pub cancel_deadline: u64,
    pub appointment_at: u64,
    pub reschedule_count: u32,
    pub state: BookingState,
    pub dispute_opener: Option<Address>,
    pub disputed_at: Option<u64>,
}

impl Booking {
    /// Lift a pre-payer record: the client paid, so refunds still go to them.
    pub(crate) fn from_v0(old: BookingV0) -> Self {
        Self {
            professional: old.professional,
            client: old.client.clone(),
            token: old.token,
            amount: old.amount,
            cancel_deadline: old.cancel_deadline,
            appointment_at: old.appointment_at,
            reschedule_count: old.reschedule_count,
            state: old.state,
            dispute_opener: old.dispute_opener,
            disputed_at: old.disputed_at,
            payer: old.client.clone(),
            refund_to: old.client,
        }
    }
}

/// One entry of a [`crate::EscrowContract::create_bookings`] batch.
///
/// Each item carries the same inputs a single `create_booking` call takes,
/// minus the client: every booking in a batch has the same client, whose
/// authorization covers the whole list.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BookingItem {
    /// The id the booking is stored under; unique within the batch and unused
    /// in storage.
    pub booking_id: BookingId,
    /// Receives the deposit when the booking is released or the client is a no-show.
    pub professional: Address,
    /// Address of the token contract the deposit is denominated in.
    pub token: Address,
    /// Deposit amount in the token's smallest unit.
    pub amount: i128,
    /// UTC epoch seconds; before it the client may cancel for a refund.
    pub cancel_deadline: u64,
}

/// The id a booking is stored under: a 16-byte off-chain ULID.
pub type BookingId = BytesN<16>;
