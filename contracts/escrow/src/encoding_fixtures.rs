//! Golden fixtures for the persisted on-chain encoding of [`Booking`] and
//! [`DataKey`].
//!
//! These fixtures are raw XDR hex strings checked in beside this test module.
//! They pass only while the layout is byte-for-byte the one that was agreed:
//! the unit tests in `test.rs` build bookings with the current definition and
//! therefore always round-trip, while these fixtures fail on any field
//! addition, reorder, or retype.
//!
//! Rule: a fixture changes only together with a storage migration or a
//! version bump, and never silently. Regenerate the file only on purpose with
//! the ignored test below; it prints the diff so a reviewer can see what moved:
//!
//! ```text
//! cargo test --manifest-path contracts/escrow/Cargo.toml -- --ignored regenerate_encoding_fixtures
//! ```

extern crate std;

use std::format;
use std::println;
use std::string::String;
use std::vec::Vec as StdVec;

use soroban_sdk::testutils::{EnvTestConfig, Ledger as _};
use soroban_sdk::xdr::{FromXdr, Limits, ReadXdr, ScSpecEntry, ScSpecUdtUnionCaseV0, ToXdr};
use soroban_sdk::{Address, Bytes, BytesN, Env, Map, Symbol, TryFromVal, Val};

use crate::storage::{self, DataKey};
use crate::types::{Booking, BookingId, BookingState};

const FIXTURE_FILE: &str = include_str!("encoding_fixtures.txt");
/// Bookings in the ten-key layout stored before `payer` and `refund_to`
/// existed. Frozen: never regenerated.
const V0_FIXTURE_FILE: &str = include_str!("encoding_fixtures_v0.txt");
const FIXTURE_PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/src/encoding_fixtures.txt");

const HEADER: &str = "\
# Golden XDR fixtures for the escrow contract's persisted layouts.
# Generated with soroban-sdk 27.0.6 (pinned exactly in contracts/escrow/Cargo.toml).
# Rule: a fixture changes only together with a storage migration or a version bump, and never silently.
# Regenerate with: cargo test --manifest-path contracts/escrow/Cargo.toml -- --ignored regenerate_encoding_fixtures
";

// Fixed addresses and id: `Address::generate` draws from the test PRNG, so a
// fixture built with generated addresses would differ on every run. These are
// stable Stellar StrKey values encoded deterministically in the fixture.
const PROFESSIONAL: &str = "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR";
const CLIENT: &str = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";
const TOKEN: &str = "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR";
const BOOKING_ID_BYTE: u8 = 0x1d;

fn fixture_env() -> Env {
    let mut env = Env::default();
    env.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env
}

fn booking_id(env: &Env) -> BookingId {
    BytesN::from_array(env, &[BOOKING_ID_BYTE; 16])
}

fn booking(env: &Env, amount: i128, cancel_deadline: u64, state: BookingState) -> Booking {
    Booking {
        professional: Address::from_str(env, PROFESSIONAL),
        client: Address::from_str(env, CLIENT),
        token: Address::from_str(env, TOKEN),
        amount,
        cancel_deadline,
        appointment_at: 0,
        reschedule_count: 0,
        state,
        dispute_opener: None,
        disputed_at: None,
        payer: Address::from_str(env, CLIENT),
        refund_to: Address::from_str(env, CLIENT),
    }
}

fn locked_booking(env: &Env) -> Booking {
    booking(env, 250_000_000, 1_767_225_600, BookingState::Locked)
}

fn released_booking(env: &Env) -> Booking {
    booking(env, 42, 1_800_000_000, BookingState::Released)
}

fn refunded_booking(env: &Env) -> Booking {
    booking(env, 999_999_999, 1_700_000_000, BookingState::Refunded)
}

fn disputed_booking(env: &Env) -> Booking {
    Booking {
        professional: Address::from_str(env, PROFESSIONAL),
        client: Address::from_str(env, CLIENT),
        token: Address::from_str(env, TOKEN),
        amount: 123_456_789,
        cancel_deadline: 1_767_300_000,
        appointment_at: 1_767_400_000,
        reschedule_count: 2,
        state: BookingState::Disputed,
        dispute_opener: Some(Address::from_str(env, PROFESSIONAL)),
        disputed_at: Some(1_767_250_000),
        payer: Address::from_str(env, CLIENT),
        refund_to: Address::from_str(env, CLIENT),
    }
}

fn max_amount_booking(env: &Env) -> Booking {
    booking(env, i128::MAX, 1_767_225_600, BookingState::Locked)
}

fn min_amount_booking(env: &Env) -> Booking {
    booking(env, i128::MIN, 1_767_225_600, BookingState::Locked)
}

/// Every pinned value, in the order written to the fixture file.
fn bytes_to_vec(bytes: &soroban_sdk::Bytes) -> StdVec<u8> {
    bytes.iter().collect()
}

fn fixture_values(env: &Env) -> StdVec<(&'static str, StdVec<u8>)> {
    let id = booking_id(env);
    std::vec![
        (
            "booking.locked",
            bytes_to_vec(&locked_booking(env).to_xdr(env)),
        ),
        (
            "booking.released",
            bytes_to_vec(&released_booking(env).to_xdr(env)),
        ),
        (
            "booking.refunded",
            bytes_to_vec(&refunded_booking(env).to_xdr(env)),
        ),
        (
            "booking.disputed",
            bytes_to_vec(&disputed_booking(env).to_xdr(env)),
        ),
        (
            "booking.amount_i128_max",
            bytes_to_vec(&max_amount_booking(env).to_xdr(env)),
        ),
        (
            "booking.amount_i128_min",
            bytes_to_vec(&min_amount_booking(env).to_xdr(env)),
        ),
        ("datakey.admin", bytes_to_vec(&DataKey::Admin.to_xdr(env))),
        (
            "datakey.booking",
            bytes_to_vec(&DataKey::Booking(id).to_xdr(env)),
        ),
        (
            "datakey.pending_admin",
            bytes_to_vec(&DataKey::PendingAdmin.to_xdr(env)),
        ),
        ("datakey.paused", bytes_to_vec(&DataKey::Paused.to_xdr(env))),
    ]
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::new();
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn hex_decode(hex: &str) -> StdVec<u8> {
    let bytes = hex.as_bytes();
    assert_eq!(bytes.len() % 2, 0, "fixture hex must have an even length");
    let mut out = StdVec::with_capacity(bytes.len() / 2);
    let mut index = 0;
    while index < bytes.len() {
        let pair = &hex[index..index + 2];
        out.push(
            u8::from_str_radix(pair, 16).unwrap_or_else(|_| panic!("bad fixture hex `{pair}`")),
        );
        index += 2;
    }
    out
}

fn parse_fixtures(content: &str) -> StdVec<(String, String)> {
    let mut out = StdVec::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (key, value) = line
            .split_once('=')
            .unwrap_or_else(|| panic!("fixture line is not `key=hex`: `{line}`"));
        out.push((String::from(key.trim()), String::from(value.trim())));
    }
    out
}

fn generated_fixture_file(env: &Env) -> String {
    let mut out = String::from(HEADER);
    for (key, bytes) in fixture_values(env) {
        out.push_str(&format!("{key}={}\n", hex_encode(&bytes)));
    }
    out
}

fn fixture_map() -> StdVec<(String, String)> {
    parse_fixtures(FIXTURE_FILE)
}

fn decode_booking(env: &Env, fixtures: &[(String, String)], key: &str) -> Booking {
    let hex = fixtures
        .iter()
        .find(|(name, _)| name == key)
        .unwrap_or_else(|| panic!("missing booking fixture `{key}`"))
        .1
        .clone();
    let bytes = Bytes::from_slice(env, &hex_decode(&hex));
    Booking::from_xdr(env, &bytes)
        .unwrap_or_else(|_| panic!("fixture `{key}` did not decode as a Booking"))
}

fn decode_key(env: &Env, fixtures: &[(String, String)], key: &str) -> DataKey {
    let hex = fixtures
        .iter()
        .find(|(name, _)| name == key)
        .unwrap_or_else(|| panic!("missing DataKey fixture `{key}`"))
        .1
        .clone();
    let bytes = Bytes::from_slice(env, &hex_decode(&hex));
    DataKey::from_xdr(env, &bytes)
        .unwrap_or_else(|_| panic!("fixture `{key}` did not decode as a DataKey"))
}

#[test]
fn booking_and_storage_keys_match_golden_xdr_fixtures() {
    let env = fixture_env();
    let fixtures = fixture_map();
    let values = fixture_values(&env);

    assert_eq!(
        fixtures.len(),
        values.len(),
        "the fixture file has {} entries but the contract layout has {}; regenerate only with a migration or version bump",
        fixtures.len(),
        values.len()
    );

    for (key, expected_bytes) in &values {
        let expected_hex = hex_encode(expected_bytes);
        let fixture_hex = fixtures
            .iter()
            .find(|(name, _)| name == key)
            .unwrap_or_else(|| panic!("missing golden fixture `{key}`"))
            .1
            .clone();
        assert_eq!(
            fixture_hex, expected_hex,
            "golden fixture `{key}` changed. The stored Booking/DataKey layout moved. A fixture changes only together with a storage migration or a version bump, and never silently."
        );
    }
}

#[test]
fn golden_fixtures_decode_to_the_pinned_bookings_and_keys() {
    let env = fixture_env();
    let fixtures = fixture_map();

    // One booking per state, every field checked.
    assert_eq!(
        decode_booking(&env, &fixtures, "booking.locked"),
        locked_booking(&env)
    );
    assert_eq!(
        decode_booking(&env, &fixtures, "booking.released"),
        released_booking(&env)
    );
    assert_eq!(
        decode_booking(&env, &fixtures, "booking.refunded"),
        refunded_booking(&env)
    );
    assert_eq!(
        decode_booking(&env, &fixtures, "booking.disputed"),
        disputed_booking(&env)
    );

    // The four states decode to distinct variants, not only distinct bytes.
    assert_eq!(
        decode_booking(&env, &fixtures, "booking.locked").state,
        BookingState::Locked
    );
    assert_eq!(
        decode_booking(&env, &fixtures, "booking.released").state,
        BookingState::Released
    );
    assert_eq!(
        decode_booking(&env, &fixtures, "booking.refunded").state,
        BookingState::Refunded
    );
    assert_eq!(
        decode_booking(&env, &fixtures, "booking.disputed").state,
        BookingState::Disputed
    );

    // Amount boundaries at both ends of i128.
    let max_amount = decode_booking(&env, &fixtures, "booking.amount_i128_max");
    assert_eq!(max_amount.amount, i128::MAX);
    assert_eq!(
        max_amount.professional,
        Address::from_str(&env, PROFESSIONAL)
    );
    assert_eq!(max_amount.client, Address::from_str(&env, CLIENT));
    assert_eq!(max_amount.token, Address::from_str(&env, TOKEN));
    assert_eq!(max_amount.cancel_deadline, 1_767_225_600);
    assert_eq!(max_amount.appointment_at, 0);
    assert_eq!(max_amount.reschedule_count, 0);
    assert_eq!(max_amount.state, BookingState::Locked);
    assert_eq!(max_amount.dispute_opener, None);
    assert_eq!(max_amount.disputed_at, None);

    let min_amount = decode_booking(&env, &fixtures, "booking.amount_i128_min");
    assert_eq!(min_amount.amount, i128::MIN);
    assert_eq!(
        min_amount.professional,
        Address::from_str(&env, PROFESSIONAL)
    );
    assert_eq!(min_amount.client, Address::from_str(&env, CLIENT));
    assert_eq!(min_amount.token, Address::from_str(&env, TOKEN));
    assert_eq!(min_amount.cancel_deadline, 1_767_225_600);
    assert_eq!(min_amount.appointment_at, 0);
    assert_eq!(min_amount.reschedule_count, 0);
    assert_eq!(min_amount.state, BookingState::Locked);
    assert_eq!(min_amount.dispute_opener, None);
    assert_eq!(min_amount.disputed_at, None);

    // Every DataKey variant.
    assert_eq!(decode_key(&env, &fixtures, "datakey.admin"), DataKey::Admin);
    assert_eq!(
        decode_key(&env, &fixtures, "datakey.booking"),
        DataKey::Booking(booking_id(&env))
    );
    assert_eq!(
        decode_key(&env, &fixtures, "datakey.pending_admin"),
        DataKey::PendingAdmin
    );
    assert_eq!(
        decode_key(&env, &fixtures, "datakey.paused"),
        DataKey::Paused
    );
}

/// Entries written before `payer` and `refund_to` existed must still be
/// readable: each frozen pre-payer fixture is put into storage as the raw
/// bytes it was stored as, read back through `storage::get_booking`, and must
/// come out as the same booking with `payer` and `refund_to` equal to its
/// client and every other field unchanged.
#[test]
fn pre_payer_golden_bookings_still_decode_through_storage() {
    let env = fixture_env();
    let contract_id = env.register(crate::EscrowContract, ());
    let fixtures = parse_fixtures(V0_FIXTURE_FILE);
    let expected = [
        ("booking_v0.locked", locked_booking(&env)),
        ("booking_v0.released", released_booking(&env)),
        ("booking_v0.refunded", refunded_booking(&env)),
        ("booking_v0.disputed", disputed_booking(&env)),
        ("booking_v0.amount_i128_max", max_amount_booking(&env)),
        ("booking_v0.amount_i128_min", min_amount_booking(&env)),
    ];
    assert_eq!(fixtures.len(), expected.len());

    let id = booking_id(&env);
    for (key, booking) in expected {
        let hex = fixtures
            .iter()
            .find(|(name, _)| name == key)
            .unwrap_or_else(|| panic!("missing pre-payer fixture `{key}`"))
            .1
            .clone();
        let bytes = Bytes::from_slice(&env, &hex_decode(&hex));
        let raw = Val::from_xdr(&env, &bytes)
            .unwrap_or_else(|_| panic!("fixture `{key}` did not decode as a value"));
        // The frozen bytes really are the old layout, not the current one.
        let keys = Map::<Symbol, Val>::try_from_val(&env, &raw)
            .unwrap_or_else(|_| panic!("fixture `{key}` is not a map"));
        assert_eq!(keys.len(), 10, "fixture `{key}`");
        assert!(!keys.contains_key(Symbol::new(&env, "payer")));
        assert!(!keys.contains_key(Symbol::new(&env, "refund_to")));

        env.as_contract(&contract_id, || {
            env.storage()
                .persistent()
                .set(&DataKey::Booking(id.clone()), &raw);
            let decoded = storage::get_booking(&env, &id)
                .unwrap_or_else(|_| panic!("fixture `{key}` was not found"));
            assert_eq!(decoded.payer, decoded.client, "fixture `{key}`");
            assert_eq!(decoded.refund_to, decoded.client, "fixture `{key}`");
            assert_eq!(decoded, booking, "fixture `{key}`");

            // A later write stores the current layout, which reads back equal.
            storage::set_booking(&env, &id, &decoded);
            assert_eq!(storage::get_booking(&env, &id), Ok(booking.clone()));
        });
    }
}

#[test]
fn data_key_variant_order_is_pinned() {
    let entry = ScSpecEntry::from_xdr(StdVec::from(DataKey::spec_xdr()), Limits::none())
        .expect("DataKey spec did not decode");
    let union = match entry {
        ScSpecEntry::UdtUnionV0(union) => union,
        _ => panic!("DataKey spec is not a union"),
    };
    // `DataKey` is a named-variant contracttype enum, so adding a variant in
    // the middle does not change existing variant encodings; pinning the spec
    // variant order catches a new variant anywhere in the enum.
    let names: StdVec<String> = union
        .cases
        .iter()
        .map(|case| match case {
            ScSpecUdtUnionCaseV0::VoidV0(entry) => entry.name.to_utf8_string_lossy(),
            ScSpecUdtUnionCaseV0::TupleV0(entry) => entry.name.to_utf8_string_lossy(),
        })
        .collect();
    let expected = std::vec![
        String::from("Admin"),
        String::from("Booking"),
        String::from("PendingAdmin"),
        String::from("Paused"),
    ];
    assert_eq!(
        names, expected,
        "DataKey variant order changed; a new variant in the middle is a layout change"
    );
}

#[test]
fn booking_state_is_pinned_as_an_integer_discriminant_not_a_symbol() {
    let env = fixture_env();

    // `BookingState` is an integer contracttype enum: its wire form is a u32,
    // not a symbol. Pinning the XDR against the matching u32 proves it.
    assert_eq!(
        bytes_to_vec(&BookingState::Locked.to_xdr(&env)),
        bytes_to_vec(&0u32.to_xdr(&env))
    );
    assert_eq!(
        bytes_to_vec(&BookingState::Released.to_xdr(&env)),
        bytes_to_vec(&1u32.to_xdr(&env))
    );
    assert_eq!(
        bytes_to_vec(&BookingState::Refunded.to_xdr(&env)),
        bytes_to_vec(&2u32.to_xdr(&env))
    );
    assert_eq!(
        bytes_to_vec(&BookingState::Disputed.to_xdr(&env)),
        bytes_to_vec(&3u32.to_xdr(&env))
    );

    // And it must not equal the symbol encoding of its name.
    let symbol = soroban_sdk::Symbol::new(&env, "Locked");
    assert_ne!(
        bytes_to_vec(&BookingState::Locked.to_xdr(&env)),
        bytes_to_vec(&symbol.to_xdr(&env))
    );
}

#[test]
fn golden_encodings_do_not_depend_on_ledger_sequence_or_timestamp() {
    let first = fixture_env();
    let second = fixture_env();
    second.ledger().set_timestamp(9_999_999_999);
    second.ledger().set_sequence_number(123_456);

    let first_values: StdVec<(String, String)> = fixture_values(&first)
        .into_iter()
        .map(|(key, bytes)| (String::from(key), hex_encode(&bytes)))
        .collect();
    let second_values: StdVec<(String, String)> = fixture_values(&second)
        .into_iter()
        .map(|(key, bytes)| (String::from(key), hex_encode(&bytes)))
        .collect();

    assert_eq!(first_values, second_values);
}

#[test]
#[ignore = "regenerates contracts/escrow/src/encoding_fixtures.txt when run explicitly"]
fn regenerate_encoding_fixtures() {
    let env = fixture_env();
    let generated = generated_fixture_file(&env);
    let previous = FIXTURE_FILE;

    if generated == previous {
        println!("encoding fixtures are already up to date; nothing changed.");
        return;
    }

    let old_entries = parse_fixtures(previous);
    let new_entries = parse_fixtures(&generated);

    println!("encoding fixture diff:");
    for (key, old_value) in &old_entries {
        match new_entries.iter().find(|(name, _)| name == key) {
            Some((_, new_value)) if new_value == old_value => {}
            Some((_, new_value)) => {
                println!("- {key}={old_value}");
                println!("+ {key}={new_value}");
            }
            None => println!("- {key}={old_value}"),
        }
    }
    for (key, new_value) in &new_entries {
        if !old_entries.iter().any(|(name, _)| name == key) {
            println!("+ {key}={new_value}");
        }
    }

    std::fs::write(FIXTURE_PATH, generated).unwrap_or_else(|error| {
        panic!("could not write {FIXTURE_PATH}: {error}");
    });
    println!("wrote {FIXTURE_PATH}");
}
