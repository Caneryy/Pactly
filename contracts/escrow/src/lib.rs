#![no_std]

//! Pactly escrow contract.
//!
//! Story 1.2 defines the on-chain data model — [`Booking`], [`BookingState`],
//! [`Error`] and the storage keys — plus `initialize`, which records the
//! administrator. Story 1.3 adds `create_booking`, the one path that locks a
//! deposit in the contract's own custody, and Story 1.4 adds `release`, the one
//! path it leaves for the professional when the client confirms the session.
//! Story 1.5 extends the same `#[contractimpl]` block with the three ways a
//! booking ends without that confirmation — `cancel_by_professional`,
//! `cancel_by_client` and `claim_no_show` — each signed by the party it serves.
//! An administrator can propose and cancel a successor; only the proposed
//! address can accept. The administrator can also pause new deposits.

pub mod error;
pub mod events;
pub mod storage;
pub mod types;

pub use error::Error;
pub use types::{Booking, BookingId, BookingItem, BookingState};

use soroban_sdk::{contract, contractimpl, token::TokenClient, Address, Env, Vec};

use storage::LEDGER_CLOSE_SECONDS;

/// How long a booking must stay readable *after* its `cancel_deadline`.
///
/// The deadline ends the free-cancellation window, it does not settle the
/// booking: `claim_no_show` may only transfer a deposit to the professional
/// once the deadline has passed, and a late `cancel_by_client` likewise. A
/// booking whose entry expired at the deadline would therefore archive exactly
/// as that window opens, stranding the deposit. 30 days is the grace period
/// between the two.
const SETTLEMENT_MARGIN_SECONDS: u64 = 30 * 86_400;

/// How far into the future a `cancel_deadline` may sit, in seconds.
///
/// A booking's storage entry lives for [`storage::BUMP_LEDGERS`] ledgers past
/// its last write. The accepted deadline stops a full
/// [`SETTLEMENT_MARGIN_SECONDS`] short of that, so the record outlives not just
/// the deadline but the window in which the deadline can still be acted on.
const MAX_DEADLINE_AHEAD_SECONDS: u64 =
    storage::BUMP_LEDGERS as u64 * LEDGER_CLOSE_SECONDS - SETTLEMENT_MARGIN_SECONDS;

/// Largest number of booking ids `get_bookings` will read in one call.
///
/// Enforced in the contract so a caller cannot turn a view into an unbounded
/// ledger walk. The bound is public so tests and later reconcilers can size
/// their batches against the same number.
pub const MAX_GET_BOOKINGS: u32 = 20;
/// Largest number of items `create_bookings` will lock in one call.
///
/// The bound keeps one batch inside a single Stellar transaction's resource
/// limits: every item adds a token transfer, a booking entry write and a
/// `locked` event. Measured at this bound in the test environment (which
/// enforces mainnet limits), 10 items use 2,574,345 CPU instructions (limit
/// 400,000,000), 342,831 bytes of memory (limit 41,943,040), 13 ledger writes
/// (limit 200), 5,600 write bytes (limit 132,096) and 6,160 bytes of contract
/// events (limit 16,384). Events are the binding limit, so 10 leaves about
/// 10 KB of headroom for the Wasm and token-contract overhead a test contract
/// does not model. An over-long list is refused up front with
/// [`Error::BatchTooLarge`] rather than truncated.
pub const MAX_CREATE_BOOKINGS: u32 = 10;
/// How many times a locked booking may move through [`EscrowContract::reschedule`].
///
/// A cap keeps a booking from being rolled forward forever while the deposit
/// stays locked, and it bounds how often both parties have to re-sign.
pub const MAX_RESCHEDULES: u32 = 3;

#[contract]
pub struct EscrowContract;

#[contractimpl]
impl EscrowContract {
    /// Record the contract administrator. Callable exactly once.
    ///
    /// Requires `admin`'s authorization, so nobody can claim the role on
    /// someone else's behalf. A second call leaves the stored admin untouched
    /// and returns [`Error::AlreadyInitialized`].
    pub fn initialize(env: Env, admin: Address) -> Result<(), Error> {
        admin.require_auth();

        if storage::has_admin(&env) {
            return Err(Error::AlreadyInitialized);
        }

        storage::set_admin(&env, &admin);
        Ok(())
    }

    /// Read the contract administrator.
    ///
    /// Returns [`Error::NotInitialized`] before `initialize` has run.
    pub fn get_admin(env: Env) -> Result<Address, Error> {
        storage::get_admin(&env)
    }

    /// Read one booking by id.
    ///
    /// Requires no authorization: booking ids are generated off chain and carry
    /// no secret, and a client or indexer needs the record without becoming a
    /// party. Never writes — a view call must not bump TTL, or a near-expiry
    /// entry would turn a read into a ledger mutation.
    ///
    /// Returns the full [`Booking`] or [`Error::BookingNotFound`].
    pub fn get_booking(env: Env, booking_id: BookingId) -> Result<Booking, Error> {
        storage::get_booking(&env, &booking_id)
    }

    /// Read a bounded batch of bookings by id.
    ///
    /// Same authorization and write rules as [`Self::get_booking`]. The result
    /// is aligned with `ids`: a missing, unknown or expired id yields `None` in
    /// that slot rather than failing the whole batch, so one archived entry
    /// near TTL expiry cannot hide the rest. A batch larger than
    /// [`MAX_GET_BOOKINGS`] is rejected with [`Error::BatchTooLarge`] rather
    /// than truncated.
    pub fn get_bookings(env: Env, ids: Vec<BookingId>) -> Result<Vec<Option<Booking>>, Error> {
        if ids.len() > MAX_GET_BOOKINGS {
            return Err(Error::BatchTooLarge);
        }

        let mut bookings = Vec::new(&env);
        for booking_id in ids.iter() {
            bookings.push_back(storage::get_booking(&env, &booking_id).ok());
        }
        Ok(bookings)
    }

    /// Propose a replacement administrator. A later proposal replaces this one.
    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        let admin = storage::get_admin(&env)?;
        admin.require_auth();

        if new_admin == admin || new_admin == env.current_contract_address() {
            return Err(Error::InvalidAdmin);
        }

        storage::set_pending_admin(&env, &new_admin);
        events::AdminProposed { admin, new_admin }.publish(&env);
        Ok(())
    }

    /// Accept the role using the pending administrator's own authorization.
    pub fn accept_admin(env: Env) -> Result<(), Error> {
        let new_admin = storage::get_pending_admin(&env).ok_or(Error::NoPendingAdmin)?;
        new_admin.require_auth();

        let old_admin = storage::get_admin(&env)?;
        storage::set_admin(&env, &new_admin);
        storage::clear_pending_admin(&env);
        events::AdminAccepted {
            old_admin,
            new_admin,
        }
        .publish(&env);
        Ok(())
    }

    /// Withdraw the current administrator's pending proposal.
    pub fn cancel_admin_proposal(env: Env) -> Result<(), Error> {
        let admin = storage::get_admin(&env)?;
        admin.require_auth();
        let proposed_admin = storage::get_pending_admin(&env).ok_or(Error::NoPendingAdmin)?;

        storage::clear_pending_admin(&env);
        events::AdminCancelled {
            admin,
            proposed_admin,
        }
        .publish(&env);
        Ok(())
    }

    /// Read the pending proposal, if there is one.
    pub fn get_pending_admin(env: Env) -> Option<Address> {
        storage::get_pending_admin(&env)
    }

    /// Toggle the deposit pause. Repeating the current value requires auth but
    /// does not write storage or publish a change event.
    pub fn set_paused(env: Env, paused: bool) -> Result<(), Error> {
        let admin = storage::get_admin(&env)?;
        admin.require_auth();
        if storage::is_paused(&env) != paused {
            storage::set_paused(&env, paused);
            events::PauseChanged { admin, paused }.publish(&env);
        }
        Ok(())
    }

    /// Read whether new deposits are disabled.
    pub fn is_paused(env: Env) -> bool {
        storage::is_paused(&env)
    }

    /// Lock a booking's deposit in the contract's custody.
    ///
    /// Requires `client`'s authorization, and `payer`'s as well when the two
    /// differ: the account that owns the booking and the account that funds it
    /// need not be the same, but neither may be signed for by the platform.
    /// When they are equal a single authorization covers both. The deposit is
    /// pulled from `payer` through the `token` contract into
    /// `env.current_contract_address()`, where it stays until Story 1.4's
    /// `release` or one of Story 1.5's three cancellation paths decides its
    /// outcome. `refund_to` is stored as `payer`.
    ///
    /// `amount` is in the token's smallest unit; `cancel_deadline` is UTC epoch
    /// seconds, the same unit as the ledger timestamp.
    ///
    /// Authorization is checked first, then every validation, and only then is
    /// anything done: the transfer, the write and the event all come after the
    /// last check, so a rejected call has moved no tokens and left no trace.
    /// [`Error::NotInitialized`] before `initialize` has run,
    /// [`Error::InvalidAmount`] for a non-positive amount,
    /// [`Error::InvalidDeadline`] for a deadline already past or further out
    /// than a stored record's settleable lifetime, [`Error::InvalidParties`]
    /// when the professional is the client or this contract, or when the
    /// payer is the professional or this contract, and
    /// [`Error::BookingExists`] for an id already in use.
    /// [`Error::Paused`] while new deposits are disabled.
    pub fn create_booking(
        env: Env,
        booking_id: BookingId,
        professional: Address,
        client: Address,
        payer: Address,
        token: Address,
        amount: i128,
        cancel_deadline: u64,
    ) -> Result<(), Error> {
        client.require_auth();
        if payer != client {
            payer.require_auth();
        }

        // Auth first, so an unsigned call never learns anything; this guard
        // next, so no deposit can be locked in a contract that has no admin.
        if !storage::has_admin(&env) {
            return Err(Error::NotInitialized);
        }

        if storage::is_paused(&env) {
            return Err(Error::Paused);
        }

        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        // A deadline in the past is rejected rather than treated as an instant
        // no-show: it would create a booking whose free-cancellation window was
        // already shut, so `claim_no_show` could hand the deposit to the
        // professional the moment it exists.
        let now = env.ledger().timestamp();
        if cancel_deadline <= now
            || cancel_deadline > now.saturating_add(MAX_DEADLINE_AHEAD_SECONDS)
        {
            return Err(Error::InvalidDeadline);
        }

        // A booking whose professional is its own client would round-trip the
        // deposit back to whoever paid it, and still count as a completed
        // session for that provider. The contract cannot be a party either: it
        // is the custodian, and paying itself would make the deposit
        // unreachable by either settlement path. The payer is held to the same
        // two exclusions: funding from the professional or from the contract
        // would make the lock a no-op or a self-payment.
        let escrow = env.current_contract_address();
        if professional == client
            || professional == escrow
            || payer == professional
            || payer == escrow
        {
            return Err(Error::InvalidParties);
        }

        if storage::has_booking(&env, &booking_id) {
            return Err(Error::BookingExists);
        }

        // The money moves before anything is written, so a failed transfer —
        // an underfunded payer, say — leaves no record behind.
        TokenClient::new(&env, &token).transfer(&payer, &escrow, &amount);

        let booking = Booking {
            professional,
            client,
            token,
            amount,
            cancel_deadline,
            // `create_booking` does not take an appointment time yet; zero
            // means "not recorded", and `claim_no_show` then keeps the
            // original `cancel_deadline` rule.
            appointment_at: 0,
            reschedule_count: 0,
            state: BookingState::Locked,
            dispute_opener: None,
            disputed_at: None,
            payer: payer.clone(),
            refund_to: payer,
        };
        storage::set_booking(&env, &booking_id, &booking);

        // Emitted last: the event is how the rest of the system learns money
        // moved, so it must not exist unless it did.
        events::publish_locked(&env, booking_id, &booking);

        Ok(())
    }

    /// Lock several bookings for one client in a single all-or-nothing call.
    ///
    /// Requires `client`'s authorization once for the whole list. Every item
    /// passes the same checks [`Self::create_booking`] applies — initialized
    /// contract, not paused, positive amount, deadline inside the live window,
    /// distinct parties and an unused id — and the first failure aborts the
    /// whole call before any token moves. A repeated id inside one list is
    /// [`Error::DuplicateBookingId`]; a booking id already in storage is
    /// [`Error::BookingExists`]. An empty list is [`Error::EmptyBookingList`],
    /// and a list longer than [`MAX_CREATE_BOOKINGS`] is
    /// [`Error::BatchTooLarge`].
    ///
    /// Items may name different professionals and different tokens in the same
    /// list; each booking is stored as an ordinary independent record with its
    /// own token and parties, so release, cancellation and no-show work on it
    /// exactly as on a singly created booking. All amounts are summed with
    /// checked arithmetic, so a list whose total overflows an `i128` is refused
    /// with [`Error::InvalidAmount`] before any transfer.
    ///
    /// Every token transfer runs before any record is written. A transfer that
    /// fails (an underfunded client, say) traps the invocation and the host
    /// rolls back the earlier transfers, so a shortfall on the last item leaves
    /// no record, no event and no earlier transfer behind. After all transfers
    /// succeed, one `locked` event is published per item, in list order.
    pub fn create_bookings(
        env: Env,
        client: Address,
        items: Vec<BookingItem>,
    ) -> Result<(), Error> {
        client.require_auth();

        if !storage::has_admin(&env) {
            return Err(Error::NotInitialized);
        }

        if storage::is_paused(&env) {
            return Err(Error::Paused);
        }

        let len = items.len();
        if len == 0 {
            return Err(Error::EmptyBookingList);
        }
        if len > MAX_CREATE_BOOKINGS {
            return Err(Error::BatchTooLarge);
        }

        let escrow = env.current_contract_address();
        let now = env.ledger().timestamp();
        let mut total: i128 = 0;

        // Validate every item before any token moves: the first failure aborts
        // the whole batch, so a later bad item cannot leave earlier ones locked.
        for i in 0..len {
            if let Some(item) = items.get(i) {
                if item.amount <= 0 {
                    return Err(Error::InvalidAmount);
                }

                if !timestamp_is_inside_live_window(now, item.cancel_deadline) {
                    return Err(Error::InvalidDeadline);
                }

                if item.professional == client || item.professional == escrow {
                    return Err(Error::InvalidParties);
                }

                // A repeated id inside this same list gets its own refusal,
                // distinct from an id already stored by an earlier call.
                for j in 0..i {
                    if let Some(earlier) = items.get(j) {
                        if earlier.booking_id == item.booking_id {
                            return Err(Error::DuplicateBookingId);
                        }
                    }
                }

                if storage::has_booking(&env, &item.booking_id) {
                    return Err(Error::BookingExists);
                }

                // Checked so a list whose amounts would overflow `i128` is
                // refused before the first transfer rather than wrapping.
                total = total.checked_add(item.amount).ok_or(Error::InvalidAmount)?;
            }
        }
        let _ = total;

        // Move every deposit before writing anything; a failed transfer traps
        // and rolls back the earlier ones with it.
        for item in items.iter() {
            TokenClient::new(&env, &item.token).transfer(&client, &escrow, &item.amount);
        }

        // All transfers succeeded. Each booking becomes an ordinary independent
        // record, and its `locked` event is published in list order.
        for item in items.iter() {
            let booking = Booking {
                professional: item.professional,
                client: client.clone(),
                token: item.token,
                amount: item.amount,
                cancel_deadline: item.cancel_deadline,
                appointment_at: 0,
                reschedule_count: 0,
                state: BookingState::Locked,
                dispute_opener: None,
                disputed_at: None,
                // A batch is always funded by its client.
                payer: client.clone(),
                refund_to: client.clone(),
            };
            storage::set_booking(&env, &item.booking_id, &booking);
            events::publish_locked(&env, item.booking_id, &booking);
        }

        Ok(())
    }

    /// Pay a locked deposit out to the booking's professional.
    ///
    /// Requires the authorization of the **client recorded on the booking**, not
    /// of whoever submitted the transaction: the client is the only party who
    /// can declare the work done, so the platform's own key can never release a
    /// deposit. The record has to be read before the contract knows whose
    /// signature to demand, so the lookup precedes the auth check and an unknown
    /// id is answerable without a signature — booking ids are generated off
    /// chain and carry no secret.
    ///
    /// The full stored `amount` moves from `env.current_contract_address()` to
    /// the professional through the booking's own token; no fee, no cut, no
    /// partial release. The record then becomes [`BookingState::Released`],
    /// which is terminal.
    ///
    /// [`Error::BookingNotFound`] for an unknown id, and [`Error::InvalidState`]
    /// for a booking that has already been released or refunded — so a repeated
    /// call pays the professional exactly once.
    pub fn release(env: Env, booking_id: BookingId) -> Result<(), Error> {
        let mut booking = storage::get_booking(&env, &booking_id)?;

        booking.client.require_auth();

        // Checked after auth: only the client may learn whether their own
        // booking is still releasable.
        if booking.state != BookingState::Locked {
            return Err(Error::InvalidState);
        }

        // Same order as `create_booking`. Atomicity is the host's doing, not the
        // ordering's: a token that traps aborts the whole invocation and rolls
        // back every write, so no booking can read `Released` without the money
        // having moved whichever way round these two run. The order that is kept
        // is the house pattern — one shape for every money path in this
        // contract. Story 1.5's three cancellation paths keep that same shape
        // through their own shared `settle` helper.
        TokenClient::new(&env, &booking.token).transfer(
            &env.current_contract_address(),
            &booking.professional,
            &booking.amount,
        );

        booking.state = BookingState::Released;
        storage::set_booking(&env, &booking_id, &booking);

        // Emitted last, for the same reason as `locked`: the event must not
        // exist unless the money really moved.
        events::publish_released(&env, booking_id, &booking);

        Ok(())
    }

    /// Call a booking off on the professional's side, refunding `refund_to`.
    ///
    /// Requires the authorization of the **professional recorded on the
    /// booking**. The full stored `amount` goes to the booking's `refund_to`
    /// and the record becomes [`BookingState::Refunded`], **whatever the ledger
    /// clock says**: the free-cancellation window bounds what the *client* may
    /// do, and a professional is never paid for a session they themselves
    /// cancelled, no matter how late they call it off.
    ///
    /// Emits `cancelled` rather than `refunded`, because a provider's
    /// cancellation count is derived from that name alone.
    ///
    /// [`Error::BookingNotFound`] for an unknown id, and [`Error::InvalidState`]
    /// for a booking already released or refunded.
    pub fn cancel_by_professional(env: Env, booking_id: BookingId) -> Result<(), Error> {
        let mut booking = storage::get_booking(&env, &booking_id)?;

        booking.professional.require_auth();

        // Checked after auth, as in `release`: only a party to the booking may
        // learn whether it is still settleable.
        if booking.state != BookingState::Locked {
            return Err(Error::InvalidState);
        }

        // No clock comparison anywhere in this path, deliberately: a deadline
        // that has passed is the end of the client's free-cancellation window
        // and says nothing about the professional's obligations.
        settle(&env, &booking_id, &mut booking, Payee::RefundTo);

        events::publish_cancelled(&env, booking_id, &booking);

        Ok(())
    }

    /// Call a booking off on the client's side, refunding or forfeiting.
    ///
    /// Requires the authorization of the **client recorded on the booking**. The
    /// ledger clock decides only where the deposit goes:
    /// - `now <= cancel_deadline` — inside the free-cancellation window. The
    ///   full amount returns to `refund_to`, the record becomes
    ///   [`BookingState::Refunded`] and a `refunded` event is emitted. The
    ///   boundary second belongs to the client: the deadline is published to
    ///   them as the end of that window, so the window includes it.
    /// - `now > cancel_deadline` — a late cancellation. The full amount goes to
    ///   the professional, the record becomes [`BookingState::Released`] and a
    ///   `forfeited` event is emitted — never `released`, which would count the
    ///   booking as a session the professional held.
    ///
    /// No partial refund, no fee, no split: whichever side the clock picks
    /// receives the whole stored amount.
    ///
    /// [`Error::BookingNotFound`] for an unknown id, and [`Error::InvalidState`]
    /// for a booking already released or refunded.
    pub fn cancel_by_client(env: Env, booking_id: BookingId) -> Result<(), Error> {
        let mut booking = storage::get_booking(&env, &booking_id)?;

        booking.client.require_auth();

        if booking.state != BookingState::Locked {
            return Err(Error::InvalidState);
        }

        // `<=`, not `<`: the client keeps the second the deadline names.
        if env.ledger().timestamp() <= booking.cancel_deadline {
            settle(&env, &booking_id, &mut booking, Payee::RefundTo);
            events::publish_refunded(&env, booking_id, &booking);
        } else {
            settle(&env, &booking_id, &mut booking, Payee::Professional);
            events::publish_forfeited(&env, booking_id, &booking);
        }

        Ok(())
    }

    /// Claim the deposit of a booking whose client never came back.
    ///
    /// Requires the authorization of the **professional recorded on the
    /// booking**. This is the counterpart of [`Self::cancel_by_professional`]
    /// for a silent client: a client who simply never signs anything would
    /// otherwise strand the deposit in the contract forever.
    ///
    /// Legal only once the client's free-cancellation window has shut —
    /// [`Error::TooEarly`] while `now <= cancel_deadline`, since until then the
    /// client is still entitled to cancel for a full refund. After it, the full
    /// amount goes to the professional, the record becomes
    /// [`BookingState::Released`] and a `forfeited` event is emitted, the very
    /// same outcome a late [`Self::cancel_by_client`] produces: one event for
    /// one outcome, whoever initiates it.
    ///
    /// A passed deadline is not proof the session is over — it only means the
    /// free-cancellation window closed — so this path claims a forfeited
    /// deposit, never a delivered session. That is why it may not emit
    /// `released`.
    ///
    /// [`Error::BookingNotFound`] for an unknown id, and [`Error::InvalidState`]
    /// for a booking already released or refunded.
    pub fn claim_no_show(env: Env, booking_id: BookingId) -> Result<(), Error> {
        let mut booking = storage::get_booking(&env, &booking_id)?;

        booking.professional.require_auth();

        // State before the clock: a booking that is already terminal is refused
        // for that reason on every path, whenever the claim was made.
        if booking.state != BookingState::Locked {
            return Err(Error::InvalidState);
        }

        // An unmoved booking has no recorded appointment (`appointment_at` is
        // zero), so the claim still opens the second after `cancel_deadline` —
        // the mirror of `cancel_by_client`. After a reschedule the appointment
        // is stored, and a no-show may not be claimed until that new time has
        // passed: moving the slot a week later must not leave the professional
        // able to claim at the old deadline.
        let claim_after = if booking.appointment_at > 0 {
            booking.appointment_at
        } else {
            booking.cancel_deadline
        };
        if env.ledger().timestamp() <= claim_after {
            return Err(Error::TooEarly);
        }

        settle(&env, &booking_id, &mut booking, Payee::Professional);

        events::publish_forfeited(&env, booking_id, &booking);

        Ok(())
    }

    /// Freeze a locked deposit while either booking party contests settlement.
    pub fn open_dispute(env: Env, booking_id: BookingId, opener: Address) -> Result<(), Error> {
        opener.require_auth();
        let mut booking = storage::get_booking(&env, &booking_id)?;
        if opener != booking.client && opener != booking.professional {
            return Err(Error::InvalidDisputeOpener);
        }
        if booking.state != BookingState::Locked {
            return Err(Error::InvalidState);
        }

        let opened_at = env.ledger().timestamp();
        booking.state = BookingState::Disputed;
        booking.dispute_opener = Some(opener.clone());
        booking.disputed_at = Some(opened_at);
        storage::set_booking(&env, &booking_id, &booking);
        events::DisputeOpened {
            booking_id,
            amount: booking.amount,
        }
        .publish(&env);
        Ok(())
    }

    /// Let the original opener lift the freeze without settling the deposit.
    pub fn withdraw_dispute(env: Env, booking_id: BookingId) -> Result<(), Error> {
        let mut booking = storage::get_booking(&env, &booking_id)?;
        let opener = booking.dispute_opener.clone().ok_or(Error::InvalidState)?;
        opener.require_auth();
        if booking.state != BookingState::Disputed {
            return Err(Error::InvalidState);
        }

        booking.state = BookingState::Locked;
        storage::set_booking(&env, &booking_id, &booking);
        events::DisputeWithdrawn {
            booking_id,
            amount: booking.amount,
        }
        .publish(&env);
        Ok(())
    }

    /// Distribute the whole disputed deposit according to the admin's decision.
    pub fn resolve_dispute(
        env: Env,
        booking_id: BookingId,
        to_client: i128,
        to_professional: i128,
    ) -> Result<(), Error> {
        storage::get_admin(&env)?.require_auth();
        let mut booking = storage::get_booking(&env, &booking_id)?;
        if booking.state != BookingState::Disputed {
            return Err(Error::InvalidState);
        }
        if to_client < 0
            || to_professional < 0
            || to_client.checked_add(to_professional) != Some(booking.amount)
        {
            return Err(Error::InvalidResolutionAmounts);
        }

        let token = TokenClient::new(&env, &booking.token);
        let escrow = env.current_contract_address();
        // The client's share is a refund, so it goes where every other
        // refund goes.
        if to_client > 0 {
            token.transfer(&escrow, &booking.refund_to, &to_client);
        }
        if to_professional > 0 {
            token.transfer(&escrow, &booking.professional, &to_professional);
        }

        // A full client refund is Refunded; any professional payout is Released.
        booking.state = if to_professional == 0 {
            BookingState::Refunded
        } else {
            BookingState::Released
        };
        storage::set_booking(&env, &booking_id, &booking);
        events::DisputeResolved {
            booking_id,
            to_professional,
        }
        .publish(&env);
        Ok(())
    }

    /// Move a locked booking to a new cancellation deadline and appointment.
    ///
    /// Requires the authorization of **both** parties recorded on the booking:
    /// a new time is a joint decision, so neither the client, the professional
    /// nor the platform's own key can move it alone. Amount, token and parties
    /// are not arguments and cannot change through this entry.
    ///
    /// Accepted only while the booking is [`BookingState::Locked`] and the
    /// current `cancel_deadline` has not passed (`now <= cancel_deadline`, the
    /// same boundary second `cancel_by_client` still treats as inside the
    /// window). The new timestamps pass the same window `create_booking`
    /// applies to a deadline — strictly in the future, and no further out than
    /// a stored record's settleable lifetime — and `new_appointment_at` must
    /// sit strictly after `new_cancel_deadline`.
    ///
    /// A booking may move at most [`MAX_RESCHEDULES`] times. The write goes
    /// through [`storage::set_booking`], which bumps the entry's TTL so the
    /// new deadline stays inside the live window.
    ///
    /// [`Error::BookingNotFound`] for an unknown id, [`Error::InvalidState`]
    /// for a booking that is no longer `Locked`, [`Error::DeadlinePassed`]
    /// once the current window has closed, [`Error::RescheduleLimitReached`]
    /// at the cap, and [`Error::InvalidDeadline`] for timestamps the contract
    /// would also reject on create.
    pub fn reschedule(
        env: Env,
        booking_id: BookingId,
        new_cancel_deadline: u64,
        new_appointment_at: u64,
    ) -> Result<(), Error> {
        let mut booking = storage::get_booking(&env, &booking_id)?;

        booking.client.require_auth();
        booking.professional.require_auth();

        if booking.state != BookingState::Locked {
            return Err(Error::InvalidState);
        }

        let now = env.ledger().timestamp();
        if now > booking.cancel_deadline {
            return Err(Error::DeadlinePassed);
        }

        if booking.reschedule_count >= MAX_RESCHEDULES {
            return Err(Error::RescheduleLimitReached);
        }

        if !timestamp_is_inside_live_window(now, new_cancel_deadline)
            || !timestamp_is_inside_live_window(now, new_appointment_at)
            || new_appointment_at <= new_cancel_deadline
        {
            return Err(Error::InvalidDeadline);
        }

        let old_cancel_deadline = booking.cancel_deadline;
        let old_appointment_at = booking.appointment_at;

        booking.cancel_deadline = new_cancel_deadline;
        booking.appointment_at = new_appointment_at;
        booking.reschedule_count += 1;
        storage::set_booking(&env, &booking_id, &booking);

        events::Rescheduled {
            booking_id,
            old_cancel_deadline,
            new_cancel_deadline,
            old_appointment_at,
            new_appointment_at,
        }
        .publish(&env);

        Ok(())
    }

    /// Extend one booking's persistent TTL and the contract instance TTL.
    ///
    /// Permissionless: anyone may pay the fee. Returns
    /// [`Error::BookingNotFound`] when the contract has never stored
    /// `booking_id`. Terminal bookings may still be extended; the backend
    /// keeper simply stops calling this once a booking is released or
    /// refunded.
    pub fn extend_booking_ttl(env: Env, booking_id: BookingId) -> Result<(), Error> {
        storage::extend_booking_ttl(&env, &booking_id)
    }

    /// Extend the contract instance TTL without touching a booking entry.
    pub fn extend_instance_ttl(env: Env) {
        storage::extend_instance(&env);
    }
}

/// Whether `timestamp` is strictly in the future and inside the TTL-derived
/// bound `create_booking` already applies to `cancel_deadline`.
fn timestamp_is_inside_live_window(now: u64, timestamp: u64) -> bool {
    timestamp > now && timestamp <= now.saturating_add(MAX_DEADLINE_AHEAD_SECONDS)
}

/// Which side of a booking a settlement pays out to.
///
/// Not stored and not on the wire: it exists so the destination and the state
/// recorded for it are chosen together, once, instead of at each call site.
enum Payee {
    /// `refund_to` gets the deposit back; the record reads `Refunded`.
    RefundTo,
    /// The professional is paid; the record reads `Released`.
    Professional,
}

/// Move a locked booking's whole deposit out and record where it went.
///
/// The shared tail of every settlement path: transfer, then write, then the
/// caller emits. `booking` is left in the resulting terminal state so the
/// caller can publish it on the event.
///
/// [`BookingState::Released`] and [`BookingState::Refunded`] partition the two
/// destinations, so the state is derived from the payee here rather than passed
/// alongside it — no path can pay one party and record the other.
///
/// The event stays with the caller: the destination is shared between paths, the
/// reason never is.
fn settle(env: &Env, booking_id: &BookingId, booking: &mut Booking, payee: Payee) {
    let (recipient, state) = match payee {
        Payee::RefundTo => (booking.refund_to.clone(), BookingState::Refunded),
        Payee::Professional => (booking.professional.clone(), BookingState::Released),
    };

    // Transfer before the write, the house pattern `create_booking` and
    // `release` set. Atomicity is the host's doing rather than the ordering's —
    // a token that traps rolls back every write in the invocation.
    TokenClient::new(env, &booking.token).transfer(
        &env.current_contract_address(),
        &recipient,
        &booking.amount,
    );

    booking.state = state;
    storage::set_booking(env, booking_id, booking);
}

#[cfg(test)]
mod test;

#[cfg(test)]
mod proptests;

#[cfg(test)]
mod encoding_fixtures;

#[cfg(test)]
mod auth_matrix;
