//! The contract authorization matrix.
//!
//! One table states, for every public entry point, whose authorization it
//! requires. The tests below drive that table so the permission model cannot
//! drift from the code without a failing test:
//!
//! - every state-changing entry is called with authorization from every other
//!   address in the scenario, one at a time, and must fail without changing
//!   storage or balances;
//! - each entry succeeds when authorized by exactly the required address, using
//!   `mock_auths` with the matching function name and arguments;
//! - every read-only entry succeeds with no authorization at all, records no
//!   authorizations (`env.auths()`) and changes nothing;
//! - a coverage test reads the contract's generated spec entries (and the
//!   contract source, because Rust cannot enumerate generated spec statics at
//!   runtime) and fails naming any public entry that is missing from the table.

extern crate std;

use std::format;
use std::string::String;
use std::vec::Vec as StdVec;

use soroban_sdk::testutils::{
    Address as _, EnvTestConfig, Events as _, Ledger as _, MockAuth, MockAuthInvoke,
};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::xdr::{Limits, ReadXdr, ScSpecEntry};
use soroban_sdk::{Address, BytesN, ConversionError, Env, IntoVal, InvokeError, Val, Vec};

use crate::storage;
use crate::types::{Booking, BookingId, BookingItem, BookingState};
use crate::{Error, EscrowContract, EscrowContractClient};

const NOW: u64 = 1_767_225_600;
const FUNDING: i128 = 1_000_000_000;
const AMOUNT: i128 = 250_000_000;
const DEADLINE: u64 = NOW + 86_400;

/// The address whose authorization an entry point requires.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Signer {
    /// The stored administrator.
    Admin,
    /// The proposed successor in `PendingAdmin`.
    PendingAdmin,
    /// The client address passed to or recorded on the booking.
    Client,
    /// The professional address recorded on the booking.
    Professional,
    /// Either booking party may authorize (`open_dispute`).
    ClientOrProfessional,
    /// Both booking parties must authorize together (`reschedule`).
    BothParties,
    /// No authorization is required, but the call still writes (`extend_*_ttl`).
    Permissionless,
    /// A read-only entry point: no authorization and no writes.
    None,
}

impl Signer {
    fn requires_auth(self) -> bool {
        !matches!(self, Signer::Permissionless | Signer::None)
    }
}

struct MatrixRow {
    name: &'static str,
    signer: Signer,
    state_changing: bool,
    /// The generated contract spec entry for this function.
    spec_xdr: fn() -> StdVec<u8>,
}

fn spec_initialize() -> StdVec<u8> {
    EscrowContract::spec_xdr_initialize().to_vec()
}
fn spec_get_admin() -> StdVec<u8> {
    EscrowContract::spec_xdr_get_admin().to_vec()
}
fn spec_propose_admin() -> StdVec<u8> {
    EscrowContract::spec_xdr_propose_admin().to_vec()
}
fn spec_accept_admin() -> StdVec<u8> {
    EscrowContract::spec_xdr_accept_admin().to_vec()
}
fn spec_cancel_admin_proposal() -> StdVec<u8> {
    EscrowContract::spec_xdr_cancel_admin_proposal().to_vec()
}
fn spec_get_pending_admin() -> StdVec<u8> {
    EscrowContract::spec_xdr_get_pending_admin().to_vec()
}
fn spec_set_paused() -> StdVec<u8> {
    EscrowContract::spec_xdr_set_paused().to_vec()
}
fn spec_is_paused() -> StdVec<u8> {
    EscrowContract::spec_xdr_is_paused().to_vec()
}
fn spec_create_booking() -> StdVec<u8> {
    EscrowContract::spec_xdr_create_booking().to_vec()
}
fn spec_create_bookings() -> StdVec<u8> {
    EscrowContract::spec_xdr_create_bookings().to_vec()
}
fn spec_release() -> StdVec<u8> {
    EscrowContract::spec_xdr_release().to_vec()
}
fn spec_cancel_by_professional() -> StdVec<u8> {
    EscrowContract::spec_xdr_cancel_by_professional().to_vec()
}
fn spec_cancel_by_client() -> StdVec<u8> {
    EscrowContract::spec_xdr_cancel_by_client().to_vec()
}
fn spec_claim_no_show() -> StdVec<u8> {
    EscrowContract::spec_xdr_claim_no_show().to_vec()
}
fn spec_get_booking() -> StdVec<u8> {
    EscrowContract::spec_xdr_get_booking().to_vec()
}
fn spec_get_bookings() -> StdVec<u8> {
    EscrowContract::spec_xdr_get_bookings().to_vec()
}
fn spec_open_dispute() -> StdVec<u8> {
    EscrowContract::spec_xdr_open_dispute().to_vec()
}
fn spec_withdraw_dispute() -> StdVec<u8> {
    EscrowContract::spec_xdr_withdraw_dispute().to_vec()
}
fn spec_resolve_dispute() -> StdVec<u8> {
    EscrowContract::spec_xdr_resolve_dispute().to_vec()
}
fn spec_reschedule() -> StdVec<u8> {
    EscrowContract::spec_xdr_reschedule().to_vec()
}
fn spec_extend_booking_ttl() -> StdVec<u8> {
    EscrowContract::spec_xdr_extend_booking_ttl().to_vec()
}
fn spec_extend_instance_ttl() -> StdVec<u8> {
    EscrowContract::spec_xdr_extend_instance_ttl().to_vec()
}

/// The single permission table. Every public entry appears exactly once.
const MATRIX: &[MatrixRow] = &[
    MatrixRow {
        name: "initialize",
        signer: Signer::Admin,
        state_changing: true,
        spec_xdr: spec_initialize,
    },
    MatrixRow {
        name: "get_admin",
        signer: Signer::None,
        state_changing: false,
        spec_xdr: spec_get_admin,
    },
    MatrixRow {
        name: "propose_admin",
        signer: Signer::Admin,
        state_changing: true,
        spec_xdr: spec_propose_admin,
    },
    MatrixRow {
        name: "accept_admin",
        signer: Signer::PendingAdmin,
        state_changing: true,
        spec_xdr: spec_accept_admin,
    },
    MatrixRow {
        name: "cancel_admin_proposal",
        signer: Signer::Admin,
        state_changing: true,
        spec_xdr: spec_cancel_admin_proposal,
    },
    MatrixRow {
        name: "get_pending_admin",
        signer: Signer::None,
        state_changing: false,
        spec_xdr: spec_get_pending_admin,
    },
    MatrixRow {
        name: "set_paused",
        signer: Signer::Admin,
        state_changing: true,
        spec_xdr: spec_set_paused,
    },
    MatrixRow {
        name: "is_paused",
        signer: Signer::None,
        state_changing: false,
        spec_xdr: spec_is_paused,
    },
    MatrixRow {
        name: "create_booking",
        signer: Signer::Client,
        state_changing: true,
        spec_xdr: spec_create_booking,
    },
    MatrixRow {
        name: "create_bookings",
        signer: Signer::Client,
        state_changing: true,
        spec_xdr: spec_create_bookings,
    },
    MatrixRow {
        name: "release",
        signer: Signer::Client,
        state_changing: true,
        spec_xdr: spec_release,
    },
    MatrixRow {
        name: "cancel_by_professional",
        signer: Signer::Professional,
        state_changing: true,
        spec_xdr: spec_cancel_by_professional,
    },
    MatrixRow {
        name: "cancel_by_client",
        signer: Signer::Client,
        state_changing: true,
        spec_xdr: spec_cancel_by_client,
    },
    MatrixRow {
        name: "claim_no_show",
        signer: Signer::Professional,
        state_changing: true,
        spec_xdr: spec_claim_no_show,
    },
    MatrixRow {
        name: "get_booking",
        signer: Signer::None,
        state_changing: false,
        spec_xdr: spec_get_booking,
    },
    MatrixRow {
        name: "get_bookings",
        signer: Signer::None,
        state_changing: false,
        spec_xdr: spec_get_bookings,
    },
    MatrixRow {
        name: "open_dispute",
        signer: Signer::ClientOrProfessional,
        state_changing: true,
        spec_xdr: spec_open_dispute,
    },
    MatrixRow {
        name: "withdraw_dispute",
        signer: Signer::Client,
        state_changing: true,
        spec_xdr: spec_withdraw_dispute,
    },
    MatrixRow {
        name: "resolve_dispute",
        signer: Signer::Admin,
        state_changing: true,
        spec_xdr: spec_resolve_dispute,
    },
    MatrixRow {
        name: "reschedule",
        signer: Signer::BothParties,
        state_changing: true,
        spec_xdr: spec_reschedule,
    },
    MatrixRow {
        name: "extend_booking_ttl",
        signer: Signer::Permissionless,
        state_changing: true,
        spec_xdr: spec_extend_booking_ttl,
    },
    MatrixRow {
        name: "extend_instance_ttl",
        signer: Signer::Permissionless,
        state_changing: true,
        spec_xdr: spec_extend_instance_ttl,
    },
];

const TO_CLIENT: i128 = 100_000_000;
const TO_PROFESSIONAL: i128 = AMOUNT - TO_CLIENT;
const NEW_DEADLINE: u64 = DEADLINE + 3_600;
const NEW_APPOINTMENT: u64 = DEADLINE + 7_200;

struct Harness {
    env: Env,
    contract_id: Address,
    contract: EscrowContractClient<'static>,
    admin: Address,
    pending: Address,
    client_addr: Address,
    professional: Address,
    outsider: Address,
    token: Address,
    booking_id: BookingId,
}

impl Harness {
    /// Registers a contract and a token, with `admin` recorded when
    /// `initialized`, a pending proposal when `initialized`, and a locked
    /// booking when `locked`.
    fn new(initialized: bool, locked: bool) -> Self {
        let mut env = Env::default();
        env.set_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(NOW);
        env.mock_all_auths();

        let contract_id = env.register(EscrowContract, ());
        let contract = EscrowContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        let pending = Address::generate(&env);
        let client_addr = Address::generate(&env);
        let professional = Address::generate(&env);
        let outsider = Address::generate(&env);

        let token_admin = Address::generate(&env);
        let token = env
            .register_stellar_asset_contract_v2(token_admin)
            .address();
        StellarAssetClient::new(&env, &token).mint(&client_addr, &FUNDING);

        let booking_id = BytesN::from_array(&env, &[0x1d; 16]);

        if initialized {
            contract.initialize(&admin);
            contract.propose_admin(&pending);
        }
        if locked {
            contract.create_booking(
                &booking_id,
                &professional,
                &client_addr,
                &client_addr,
                &token,
                &AMOUNT,
                &DEADLINE,
            );
        }

        Self {
            env,
            contract_id,
            contract,
            admin,
            pending,
            client_addr,
            professional,
            outsider,
            token,
            booking_id,
        }
    }

    fn snapshot(&self) -> Snapshot {
        let token = TokenClient::new(&self.env, &self.token);
        Snapshot {
            admin: self
                .env
                .as_contract(&self.contract_id, || storage::get_admin(&self.env).ok()),
            pending: self
                .env
                .as_contract(&self.contract_id, || storage::get_pending_admin(&self.env)),
            paused: self
                .env
                .as_contract(&self.contract_id, || storage::is_paused(&self.env)),
            booking: self.env.as_contract(&self.contract_id, || {
                if storage::has_booking(&self.env, &self.booking_id) {
                    storage::get_booking(&self.env, &self.booking_id).ok()
                } else {
                    None
                }
            }),
            escrow_balance: token.balance(&self.contract_id),
            client_balance: token.balance(&self.client_addr),
            professional_balance: token.balance(&self.professional),
        }
    }

    fn own_events(&self) -> soroban_sdk::testutils::ContractEvents {
        self.env
            .events()
            .all()
            .filter_by_contract(&self.contract_id)
    }

    /// Every set of addresses whose exact mock authorizations make the entry
    /// succeed. Most entries have one single-address set; `open_dispute`
    /// accepts either party alone, and `reschedule` requires both together.
    fn authorized_sets(&self, signer: Signer) -> StdVec<StdVec<Address>> {
        match signer {
            Signer::Admin => std::vec![std::vec![self.admin.clone()]],
            Signer::PendingAdmin => std::vec![std::vec![self.pending.clone()]],
            Signer::Client => std::vec![std::vec![self.client_addr.clone()]],
            Signer::Professional => std::vec![std::vec![self.professional.clone()]],
            Signer::ClientOrProfessional => std::vec![
                std::vec![self.client_addr.clone()],
                std::vec![self.professional.clone()],
            ],
            Signer::BothParties => std::vec![std::vec![
                self.client_addr.clone(),
                self.professional.clone(),
            ]],
            Signer::Permissionless | Signer::None => StdVec::new(),
        }
    }

    fn scenario_addresses(&self) -> StdVec<Address> {
        std::vec![
            self.admin.clone(),
            self.pending.clone(),
            self.client_addr.clone(),
            self.professional.clone(),
            self.outsider.clone(),
        ]
    }

    /// One-item `create_bookings` list, using the harness booking id.
    fn batch_items(&self) -> Vec<BookingItem> {
        let mut items = Vec::new(&self.env);
        items.push_back(BookingItem {
            booking_id: self.booking_id.clone(),
            professional: self.professional.clone(),
            token: self.token.clone(),
            amount: AMOUNT,
            cancel_deadline: DEADLINE,
        });
        items
    }

    /// `actor` is the address named inside the call arguments. Only
    /// `open_dispute` names one; every other entry point reads its parties from
    /// the stored booking or fixed roles.
    fn args_for(&self, name: &str, actor: &Address) -> Vec<Val> {
        match name {
            "initialize" => (self.admin.clone(),).into_val(&self.env),
            "propose_admin" => (self.pending.clone(),).into_val(&self.env),
            "create_booking" => (
                self.booking_id.clone(),
                self.professional.clone(),
                self.client_addr.clone(),
                self.client_addr.clone(),
                self.token.clone(),
                AMOUNT,
                DEADLINE,
            )
                .into_val(&self.env),
            "create_bookings" => (self.client_addr.clone(), self.batch_items()).into_val(&self.env),
            "release"
            | "cancel_by_professional"
            | "cancel_by_client"
            | "claim_no_show"
            | "withdraw_dispute"
            | "extend_booking_ttl" => (self.booking_id.clone(),).into_val(&self.env),
            "open_dispute" => (self.booking_id.clone(), actor.clone()).into_val(&self.env),
            "resolve_dispute" => {
                (self.booking_id.clone(), TO_CLIENT, TO_PROFESSIONAL).into_val(&self.env)
            }
            "reschedule" => {
                (self.booking_id.clone(), NEW_DEADLINE, NEW_APPOINTMENT).into_val(&self.env)
            }
            "set_paused" => (true,).into_val(&self.env),
            "accept_admin"
            | "cancel_admin_proposal"
            | "extend_instance_ttl"
            | "get_admin"
            | "get_booking"
            | "get_bookings"
            | "get_pending_admin"
            | "is_paused" => ().into_val(&self.env),
            other => panic!("authorization matrix has no arguments for `{other}`"),
        }
    }

    fn invoke(&self, name: &str, actor: &Address) -> CallResult {
        match name {
            "initialize" => self.contract.try_initialize(&self.admin),
            "propose_admin" => self.contract.try_propose_admin(&self.pending),
            "accept_admin" => self.contract.try_accept_admin(),
            "cancel_admin_proposal" => self.contract.try_cancel_admin_proposal(),
            "set_paused" => self.contract.try_set_paused(&true),
            "create_booking" => self.contract.try_create_booking(
                &self.booking_id,
                &self.professional,
                &self.client_addr,
                &self.client_addr,
                &self.token,
                &AMOUNT,
                &DEADLINE,
            ),
            "create_bookings" => self
                .contract
                .try_create_bookings(&self.client_addr, &self.batch_items()),
            "release" => self.contract.try_release(&self.booking_id),
            "cancel_by_professional" => self.contract.try_cancel_by_professional(&self.booking_id),
            "cancel_by_client" => self.contract.try_cancel_by_client(&self.booking_id),
            "claim_no_show" => self.contract.try_claim_no_show(&self.booking_id),
            "open_dispute" => self.contract.try_open_dispute(&self.booking_id, actor),
            "withdraw_dispute" => self.contract.try_withdraw_dispute(&self.booking_id),
            "resolve_dispute" => {
                self.contract
                    .try_resolve_dispute(&self.booking_id, &TO_CLIENT, &TO_PROFESSIONAL)
            }
            "reschedule" => {
                self.contract
                    .try_reschedule(&self.booking_id, &NEW_DEADLINE, &NEW_APPOINTMENT)
            }
            "extend_booking_ttl" => self.contract.try_extend_booking_ttl(&self.booking_id),
            other => panic!("authorization matrix cannot invoke `{other}` here"),
        }
    }

    fn dispute_harness() -> Self {
        let h = Harness::new(true, true);
        h.env.as_contract(&h.contract_id, || {
            let mut booking = storage::get_booking(&h.env, &h.booking_id).unwrap();
            booking.state = BookingState::Disputed;
            booking.dispute_opener = Some(h.client_addr.clone());
            booking.disputed_at = Some(NOW);
            storage::set_booking(&h.env, &h.booking_id, &booking);
        });
        h
    }
}

type CallResult = Result<Result<(), ConversionError>, Result<Error, InvokeError>>;

/// Everything a rejected call must leave exactly as it found it.
#[derive(Debug, Eq, PartialEq)]
struct Snapshot {
    admin: Option<Address>,
    pending: Option<Address>,
    paused: bool,
    booking: Option<Booking>,
    escrow_balance: i128,
    client_balance: i128,
    professional_balance: i128,
}

fn harness_for(row: &MatrixRow) -> Harness {
    match row.name {
        "initialize" => Harness::new(false, false),
        "get_admin"
        | "get_pending_admin"
        | "is_paused"
        | "accept_admin"
        | "cancel_admin_proposal"
        | "propose_admin"
        | "set_paused" => Harness::new(true, false),
        "create_booking" | "create_bookings" => Harness::new(true, false),
        "extend_instance_ttl" => Harness::new(true, false),
        "release"
        | "cancel_by_professional"
        | "cancel_by_client"
        | "claim_no_show"
        | "get_booking"
        | "get_bookings"
        | "open_dispute"
        | "reschedule"
        | "extend_booking_ttl" => {
            let h = Harness::new(true, true);
            if row.name == "claim_no_show" {
                // Past the cancellation deadline so the only thing a wrong
                // signer can fail on is authorization, not the clock.
                h.env.ledger().set_timestamp(DEADLINE + 1);
            }
            h
        }
        "withdraw_dispute" | "resolve_dispute" => Harness::dispute_harness(),
        other => panic!("no scenario for `{other}`"),
    }
}

fn auth_invoke<'a>(
    h: &'a Harness,
    row: &MatrixRow,
    signer: &Address,
    args: Vec<Val>,
    token_transfer: &'a MockAuthInvoke<'a>,
) -> MockAuthInvoke<'a> {
    let sub_invokes: &[MockAuthInvoke] = if (row.name == "create_booking"
        || row.name == "create_bookings")
        && row.signer == Signer::Client
        && signer == &h.client_addr
    {
        core::slice::from_ref(token_transfer)
    } else {
        &[]
    };
    MockAuthInvoke {
        contract: &h.contract_id,
        fn_name: row.name,
        args,
        sub_invokes,
    }
}

#[test]
fn every_state_changing_entry_rejects_every_other_signer_and_changes_nothing() {
    for row in MATRIX
        .iter()
        .filter(|row| row.state_changing && row.signer.requires_auth())
    {
        let h = harness_for(row);
        let before = h.snapshot();
        // `open_dispute` names its opener in the arguments. Keep a real party
        // there and let a different address try to sign for them.
        let actor = h.client_addr.clone();
        let args = h.args_for(row.name, &actor);
        let accepted_singles: StdVec<StdVec<Address>> = h
            .authorized_sets(row.signer)
            .into_iter()
            .filter(|set| set.len() == 1)
            .collect();

        // Any address that cannot authorize this entry alone, one at a time.
        // For `reschedule` that includes each party alone: both must sign.
        for signer in h.scenario_addresses() {
            let single = std::vec![signer.clone()];
            if accepted_singles.contains(&single) {
                continue;
            }
            let token_transfer = MockAuthInvoke {
                contract: &h.token,
                fn_name: "transfer",
                args: (h.client_addr.clone(), h.contract_id.clone(), AMOUNT).into_val(&h.env),
                sub_invokes: &[],
            };
            let invoke = auth_invoke(&h, row, &signer, args.clone(), &token_transfer);
            h.env.mock_auths(&[MockAuth {
                address: &signer,
                invoke: &invoke,
            }]);

            let result = h.invoke(row.name, &actor);
            assert_eq!(
                result,
                Err(Err(InvokeError::Abort)),
                "`{}` accepted a signature from a wrong address ({signer:?}), expected {:?}",
                row.name,
                row.signer
            );
            assert!(
                h.own_events().events().is_empty(),
                "`{}` emitted an event for a rejected signer",
                row.name
            );
            assert_eq!(
                h.snapshot(),
                before,
                "`{}` changed storage or balances for a rejected signer",
                row.name
            );
        }
    }
}

#[test]
fn every_state_changing_entry_succeeds_with_exactly_the_required_signer() {
    for row in MATRIX
        .iter()
        .filter(|row| row.state_changing && row.signer.requires_auth())
    {
        let authorization_sets = harness_for(row).authorized_sets(row.signer);
        assert!(
            !authorization_sets.is_empty(),
            "`{}` has no authorized signer set in the matrix",
            row.name
        );

        for required in authorization_sets {
            let h = harness_for(row);
            let actor = if row.name == "open_dispute" {
                required[0].clone()
            } else {
                h.client_addr.clone()
            };
            let args = h.args_for(row.name, &actor);
            let token_transfer = MockAuthInvoke {
                contract: &h.token,
                fn_name: "transfer",
                args: (h.client_addr.clone(), h.contract_id.clone(), AMOUNT).into_val(&h.env),
                sub_invokes: &[],
            };
            let invokes: StdVec<MockAuthInvoke> = required
                .iter()
                .map(|signer| auth_invoke(&h, row, signer, args.clone(), &token_transfer))
                .collect();
            let auths: StdVec<MockAuth> = required
                .iter()
                .zip(invokes.iter())
                .map(|(signer, invoke)| MockAuth {
                    address: signer,
                    invoke,
                })
                .collect();
            h.env.mock_auths(&auths);

            assert_eq!(
                h.invoke(row.name, &actor),
                Ok(Ok(())),
                "`{}` rejected its exact required signers ({:?})",
                row.name,
                row.signer
            );
        }
    }
}

#[test]
fn permissionless_entries_need_no_authorization_and_keep_stored_values() {
    for row in MATRIX
        .iter()
        .filter(|row| row.signer == Signer::Permissionless)
    {
        let h = harness_for(row);
        h.env.set_auths(&[]);
        let before = h.snapshot();

        match row.name {
            "extend_booking_ttl" => {
                assert_eq!(h.contract.try_extend_booking_ttl(&h.booking_id), Ok(Ok(())))
            }
            "extend_instance_ttl" => h.contract.extend_instance_ttl(),
            other => panic!("authorization matrix has no permissionless check for `{other}`"),
        }

        assert!(
            h.env.auths().is_empty(),
            "`{}` requested an authorization",
            row.name
        );
        assert!(
            h.own_events().events().is_empty(),
            "`{}` emitted an event",
            row.name
        );
        assert_eq!(
            h.snapshot(),
            before,
            "`{}` changed stored values or balances",
            row.name
        );
    }
}

#[test]
fn read_only_entries_need_no_authorization_and_write_nothing() {
    for row in MATRIX.iter().filter(|row| row.signer == Signer::None) {
        let h = harness_for(row);
        // Enforcing auth with no signatures supplied: read-only entries must
        // still succeed.
        h.env.set_auths(&[]);
        let before = h.snapshot();

        match row.name {
            "get_admin" => assert_eq!(h.contract.try_get_admin(), Ok(Ok(h.admin.clone()))),
            "get_booking" => {
                let expected = before.booking.clone().expect("booking exists");
                assert_eq!(h.contract.try_get_booking(&h.booking_id), Ok(Ok(expected)));
            }
            "get_bookings" => {
                let expected = before.booking.clone().expect("booking exists");
                let mut ids = Vec::new(&h.env);
                ids.push_back(h.booking_id.clone());
                let mut bookings = Vec::new(&h.env);
                bookings.push_back(Some(expected));
                assert_eq!(h.contract.try_get_bookings(&ids), Ok(Ok(bookings)));
            }
            "get_pending_admin" => assert_eq!(
                h.contract.try_get_pending_admin(),
                Ok(Ok(Some(h.pending.clone())))
            ),
            "is_paused" => assert!(!h.contract.is_paused()),
            other => panic!("authorization matrix has no read-only check for `{other}`"),
        }

        assert!(
            h.env.auths().is_empty(),
            "`{}` requested an authorization",
            row.name
        );
        assert!(
            h.own_events().events().is_empty(),
            "`{}` emitted an event",
            row.name
        );
        assert_eq!(
            h.snapshot(),
            before,
            "`{}` changed storage or balances",
            row.name
        );
    }
}

#[test]
fn a_second_call_cannot_reuse_a_consumed_authorization() {
    let h = Harness::new(true, false);
    let args: Vec<Val> = (true,).into_val(&h.env);
    h.env.mock_auths(&[MockAuth {
        address: &h.admin,
        invoke: &MockAuthInvoke {
            contract: &h.contract_id,
            fn_name: "set_paused",
            args,
            sub_invokes: &[],
        },
    }]);

    assert_eq!(h.contract.try_set_paused(&true), Ok(Ok(())));
    assert!(h.contract.is_paused());

    // Same environment, same consumed authorization entry: the next call must
    // not inherit it.
    assert_eq!(
        h.contract.try_set_paused(&false),
        Err(Err(InvokeError::Abort))
    );
    assert!(h.contract.is_paused(), "the second call changed storage");
}

#[test]
fn every_public_entry_is_in_the_authorization_matrix() {
    // Every table row must name its generated spec entry exactly once, and the
    // generated spec entry must be a FunctionV0 with the same name.
    let mut from_spec: StdVec<String> = StdVec::new();
    for row in MATRIX {
        let bytes = (row.spec_xdr)();
        let entry = ScSpecEntry::from_xdr(bytes, Limits::none())
            .unwrap_or_else(|_| panic!("generated spec entry for `{}` did not decode", row.name));
        let name = match entry {
            ScSpecEntry::FunctionV0(function) => function.name.0.to_utf8_string_lossy(),
            _ => panic!("generated spec entry for `{}` is not a function", row.name),
        };
        assert_eq!(
            name, row.name,
            "the authorization matrix names `{}` but the generated spec says `{name}`",
            row.name
        );
        assert!(
            !from_spec.iter().any(|existing| existing == &name),
            "duplicate authorization matrix row for `{name}`"
        );
        from_spec.push(name);
    }

    // Rust cannot enumerate the generated spec statics at runtime, so read the
    // contract's `pub fn` entry points from its source too: a throwaway public
    // function is named here, and every table row must still exist.
    let source = include_str!("lib.rs");
    let mut from_source: StdVec<String> = StdVec::new();
    for line in source.lines() {
        let trimmed = line.trim_start();
        if let Some(rest) = trimmed.strip_prefix("pub fn ") {
            let name = rest
                .split('(')
                .next()
                .unwrap_or("")
                .trim()
                .trim_start_matches("r#");
            assert!(!name.is_empty(), "could not parse a public entry name");
            from_source.push(String::from(name));
        }
    }

    for name in &from_source {
        assert!(
            from_spec.iter().any(|known| known == name),
            "public entry `{name}` exists on the contract but is missing from the authorization matrix; add it with the address whose authorization it needs"
        );
    }
    for name in &from_spec {
        assert!(
            from_source.iter().any(|source_name| source_name == name),
            "authorization matrix row `{name}` has no matching public entry in contracts/escrow/src/lib.rs"
        );
    }
    assert_eq!(
        from_spec.len(),
        from_source.len(),
        "the authorization matrix and the contract's public entries disagree: spec has {:?}, source has {:?}",
        from_spec,
        from_source
    );
}

// Silence an unused-helper warning in configurations that do not build every
// test above (the formatting helper is kept beside the table for diagnostics).
#[allow(dead_code)]
fn describe_row(row: &MatrixRow) -> String {
    format!("{} -> {:?}", row.name, row.signer)
}
