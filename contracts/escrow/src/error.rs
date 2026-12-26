//! Foreseeable failures of the escrow contract.
//!
//! Discriminants are explicit and stable. Pactly owns 1–9, 16–21 and 100–103;
//! 10–15 are reserved for Stellar Asset Contract failures and must never be
//! reused here. The next new escrow code must be outside these ranges and the
//! reserved token range. `backend/src/chain/errors.ts` mirrors this enum and
//! `backend/test/chain-errors.test.ts` verifies parity.

use soroban_sdk::contracterror;

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// `initialize` was called on a contract that already has an admin.
    AlreadyInitialized = 1,
    /// A contract function was called before `initialize`.
    NotInitialized = 2,
    /// A booking already exists under the supplied id.
    BookingExists = 3,
    /// No booking exists under the supplied id.
    BookingNotFound = 4,
    /// The deposit amount is not a positive number in the token's smallest unit.
    InvalidAmount = 5,
    /// The booking is not in a state that allows the requested transition.
    InvalidState = 6,
    /// The cancellation deadline is not inside the window the contract accepts:
    /// it is already in the past, or further out than a stored booking's TTL.
    InvalidDeadline = 7,
    /// The professional and the client are the same address, the payer is the
    /// professional or the escrow contract, or the professional is the escrow
    /// contract itself. None of those describes a real booking.
    InvalidParties = 8,
    /// A no-show was claimed while the free-cancellation window was still open.
    /// A timing refusal, not an illegal state: the same call becomes legal once
    /// the booking's `cancel_deadline` has passed.
    TooEarly = 9,
    // Codes 10-15 are used by the built-in Stellar asset contract. Reusing
    // them would make its transfer failures look like escrow refusals.
    /// The signer is neither the booking's client nor professional.
    InvalidDisputeOpener = 16,
    /// The resolution is negative or does not distribute the full deposit.
    InvalidResolutionAmounts = 17,
    /// A reschedule was attempted after the booking's current `cancel_deadline`.
    /// The free-cancellation window is the only time a locked booking may move.
    ///
    /// Numbered from 18 so it cannot collide with the Stellar Asset Contract's
    /// builtin codes (1–15). Code 10 is the token's `BalanceError`; mapping it
    /// here would turn an underfunded `create_booking` into a reschedule error.
    DeadlinePassed = 18,
    /// The booking has already been rescheduled as many times as the contract
    /// allows. Distinct from [`Self::InvalidState`]: the booking is still
    /// `Locked`, it simply cannot move again.
    RescheduleLimitReached = 19,
    /// A batch call was given more entries than the contract accepts:
    /// `get_bookings` past [`crate::MAX_GET_BOOKINGS`] or `create_bookings` past
    /// [`crate::MAX_CREATE_BOOKINGS`]. The call is rejected rather than
    /// truncated, so a caller never mistakes a partial batch for a complete one.
    ///
    /// Discriminant 103, clear of the Stellar asset contract's own codes
    /// (10 and up), which `try_create_booking` would otherwise decode as ours.
    BatchTooLarge = 103,
    /// `create_bookings` named the same booking id more than once in one list.
    /// A batch is all-or-nothing, so a repeated id would otherwise report
    /// `BookingExists` or silently overwrite the earlier item.
    DuplicateBookingId = 20,
    /// `create_bookings` received an empty list. An empty batch is an error,
    /// not a successful no-op: the caller asked to lock nothing.
    EmptyBookingList = 21,
    // Codes 10-15 remain reserved for Stellar Asset Contract errors.
    /// No administrator proposal exists to accept or cancel.
    NoPendingAdmin = 100,
    /// A proposal cannot name the current admin or this contract.
    InvalidAdmin = 101,
    /// New bookings are disabled until the administrator resumes them.
    Paused = 102,
}
