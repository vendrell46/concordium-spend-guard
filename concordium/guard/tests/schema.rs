//! The guard's schema, built as cargo-concordium 5 builds it: the contract
//! compiled again with `concordium-std/build-schema` into `target/concordium`
//! (`scripts/ccd-test.sh` does), then its schema functions run by the
//! engine's `generate_contract_schema_v3`.
//!
//! Wallets, CCDExplorer and `@concordium/web-sdk` use the schema to turn JSON
//! into parameters and logged events into JSON, so every type is checked
//! against the contract's own serialization, both ways. The committed copy,
//! `schema/ccd_spend_guard.schema.b64`, is what the client and the record
//! export load; a test keeps it equal to the build.

use std::collections::BTreeSet;

use base64::Engine as _;
use ccd_spend_guard::{
    CancelReason, ConfigView, Error, GuardEvent, HoldReason, InitParams, Outcome, PayMode,
    PayParams, PaymentPayload, Pending, Policy, RefusalReason, WithdrawParams,
};
use concordium_contracts_common::{
    AccountAddress, Address, Amount, ContractAddress, Cursor, Timestamp, from_bytes,
    schema::{Type, VersionedModuleSchema},
    to_bytes,
};
use concordium_smart_contract_engine::utils::generate_contract_schema_v3;
use registry_view::AgentTokenId;
use serde_json::json;

const CONTRACT: &str = "ccd_spend_guard";
const SCHEMA_WASM: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../target/concordium/wasm32v1-none/release/ccd_spend_guard.wasm"
);
const COMMITTED: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../schema/ccd_spend_guard.schema.b64"
);
const SOURCE: &str = include_str!("../src/lib.rs");

const ALICE: AccountAddress = AccountAddress([0x11; 32]);
const BOB: AccountAddress = AccountAddress([0x22; 32]);

fn schema_bytes() -> Vec<u8> {
    let wasm = std::fs::read(SCHEMA_WASM)
        .unwrap_or_else(|e| panic!("{SCHEMA_WASM}: build it first with scripts/ccd-test.sh ({e})"));
    to_bytes(&generate_contract_schema_v3(&wasm).expect("the schema functions run"))
}

fn schema() -> VersionedModuleSchema {
    from_bytes(&schema_bytes()).expect("the schema parses")
}

/// Bytes to JSON and back through the schema type; returns the JSON.
fn round_trip(ty: &Type, bytes: &[u8]) -> serde_json::Value {
    let mut cursor = Cursor::new(bytes);
    let value = ty
        .to_json(&mut cursor)
        .unwrap_or_else(|e| panic!("to JSON: {e:?}"));
    assert_eq!(cursor.offset, bytes.len(), "the schema reads every byte");
    let back = ty
        .serial_value(&value)
        .unwrap_or_else(|e| panic!("from JSON {value}: {e:?}"));
    assert_eq!(back, bytes, "{value}");
    value
}

/// Every `name = "..."` inside a `#[receive(...)]` in the contract source.
fn declared_entrypoints() -> BTreeSet<String> {
    SOURCE
        .split("#[receive(")
        .skip(1)
        .map(|rest| {
            let attr = &rest[..rest.find(")]").expect("attribute ends")];
            let start = attr.find("name = \"").expect("a name") + "name = \"".len();
            let len = attr[start..].find('"').expect("name ends");
            attr[start..start + len].to_string()
        })
        .collect()
}

fn payload() -> PaymentPayload {
    PaymentPayload {
        request_id: 258,
        payee_agent: AgentTokenId(5),
        pay_to: BOB,
        amount: Amount::from_micro_ccd(1_500_000),
        reference: [0xab; 32],
        expires_at: Timestamp::from_timestamp_millis(1_795_003_600_000),
    }
}

fn policy() -> Policy {
    Policy {
        per_payment_max: Amount::from_ccd(100),
        daily_max: Amount::from_ccd(120),
        approval_above: Amount::from_ccd(50),
    }
}

#[test]
fn the_committed_schema_is_the_one_built() {
    let built = base64::engine::general_purpose::STANDARD.encode(schema_bytes());
    if std::env::var_os("UPDATE_SCHEMA").is_some() {
        std::fs::write(COMMITTED, format!("{built}\n")).unwrap();
    }
    let committed = std::fs::read_to_string(COMMITTED).unwrap_or_default();
    assert!(
        committed.trim_end() == built,
        "the schema changed ({} base64 characters committed, {} built): run \
         `tools/clean env UPDATE_SCHEMA=1 scripts/ccd-test.sh --offline --locked` and commit it",
        committed.trim_end().len(),
        built.len()
    );
}

#[test]
fn every_entrypoint_and_the_events_have_a_schema() {
    let VersionedModuleSchema::V3(module) = schema() else {
        panic!("expected a V3 schema")
    };
    assert_eq!(
        module.contracts.keys().collect::<Vec<_>>(),
        [CONTRACT],
        "one contract"
    );
    let c = &module.contracts[CONTRACT];
    let declared = declared_entrypoints();
    assert_eq!(declared.len(), 15, "{declared:?}");
    assert_eq!(c.receive.keys().cloned().collect::<BTreeSet<_>>(), declared);
    for (name, f) in &c.receive {
        assert!(f.error.is_some(), "{name}: no error schema");
    }
    let init = c.init.as_ref().expect("init");
    assert!(init.parameter.is_some() && init.error.is_some());
    assert!(c.event.is_some(), "events have a schema");
    // Entrypoints that take nothing have no parameter in the schema.
    for name in ["deposit", "pruneExpired", "view", "pendingIds"] {
        assert!(c.receive[name].parameter.is_none(), "{name}");
    }
}

#[test]
fn every_parameter_round_trips() {
    let s = schema();
    let param = |name: &str| s.get_receive_param_schema(CONTRACT, name).unwrap();
    let init = InitParams {
        agent: ALICE,
        approver: BOB,
        registry: ContractAddress::new(12802, 0),
        policy: policy(),
    };
    round_trip(
        &s.get_init_param_schema(CONTRACT).unwrap(),
        &to_bytes(&init),
    );
    let p = payload();
    for name in ["approve", "payloadHash"] {
        round_trip(&param(name), &to_bytes(&p));
    }
    for name in ["reject", "viewPending"] {
        round_trip(&param(name), &to_bytes(&258u64));
    }
    round_trip(&param("setPaused"), &to_bytes(&true));
    round_trip(&param("setPolicy"), &to_bytes(&policy()));
    for name in ["setAgent", "setApprover"] {
        round_trip(&param(name), &to_bytes(&ALICE));
    }
    round_trip(
        &param("setRegistry"),
        &to_bytes(&ContractAddress::new(12802, 0)),
    );
    round_trip(
        &param("withdraw"),
        &to_bytes(&WithdrawParams {
            to: ALICE,
            amount: Amount::from_ccd(3),
        }),
    );
}

#[test]
fn the_pay_parameter_is_this_json() {
    // What the agent's `pay` tool sends through @concordium/web-sdk. The
    // agent id is the registry's 8-byte token id, little-endian, as hex.
    let p = payload();
    let pay = PayParams {
        payee_agent: p.payee_agent,
        pay_to: p.pay_to,
        amount: p.amount,
        reference: p.reference,
        expires_at: p.expires_at,
    };
    let value = round_trip(
        &schema().get_receive_param_schema(CONTRACT, "pay").unwrap(),
        &to_bytes(&pay),
    );
    assert_eq!(
        value,
        json!({
            "payee_agent": "0500000000000000",
            "pay_to": BOB.to_string(),
            "amount": "1500000",
            "reference": vec![0xab; 32],
            "expires_at": "2026-11-18T12:06:40+00:00",
        })
    );
}

#[test]
fn every_return_value_round_trips() {
    let s = schema();
    let rv = |name: &str| s.get_receive_return_value_schema(CONTRACT, name).unwrap();
    let outcomes = [
        Outcome::Refused {
            request_id: 1,
            reason: RefusalReason::PayeeRevoked,
        },
        Outcome::Held {
            request_id: 2,
            reason: HoldReason::DailyCap,
            payload_hash: [7; 32],
        },
        Outcome::Paid {
            request_id: 3,
            to: BOB,
            amount: Amount::from_ccd(4),
        },
        Outcome::Expired { request_id: 4 },
    ];
    for o in &outcomes {
        for name in ["pay", "approve"] {
            round_trip(&rv(name), &to_bytes(o));
        }
    }
    round_trip(
        &rv("view"),
        &to_bytes(&ConfigView {
            owner: ALICE,
            agent: BOB,
            approver: AccountAddress([0x33; 32]),
            registry: ContractAddress::new(12802, 0),
            policy: policy(),
            paused: false,
            next_request_id: 259,
            pending_count: 1,
            window_spent: Amount::from_ccd(70),
        }),
    );
    let pending = Pending {
        payload: payload(),
        reason: HoldReason::AboveThreshold,
        held_at: Timestamp::from_timestamp_millis(1_795_000_000_000),
    };
    round_trip(&rv("viewPending"), &to_bytes(&Some(pending)));
    round_trip(&rv("viewPending"), &to_bytes(&None::<Pending>));
    round_trip(&rv("pendingIds"), &to_bytes(&vec![255u64, 256, 257]));
    round_trip(&rv("payloadHash"), &to_bytes(&[9u8; 32]));
    round_trip(&rv("pruneExpired"), &to_bytes(&3u32));
}

#[test]
fn every_event_round_trips_and_none_is_missing() {
    let ty = schema().get_event_schema(CONTRACT).unwrap();
    let p = payload();
    let all = [
        GuardEvent::Refused {
            request_id: 1,
            payee_agent: p.payee_agent,
            pay_to: BOB,
            amount: p.amount,
            reason: RefusalReason::RegistryUnreadable,
        },
        GuardEvent::Held {
            request_id: 2,
            payee_agent: p.payee_agent,
            pay_to: BOB,
            amount: p.amount,
            reason: HoldReason::AboveThreshold,
            payload_hash: [7; 32],
        },
        GuardEvent::Paid {
            request_id: 3,
            payee_agent: p.payee_agent,
            pay_to: BOB,
            amount: p.amount,
            reference: p.reference,
            mode: PayMode::Approved,
        },
        GuardEvent::Expired { request_id: 4 },
        GuardEvent::Rejected {
            request_id: 5,
            by: ALICE,
        },
        GuardEvent::Deposited {
            from: Address::Contract(ContractAddress::new(1, 0)),
            amount: Amount::from_ccd(1),
        },
        GuardEvent::Withdrawn {
            to: ALICE,
            amount: Amount::from_ccd(1),
        },
        GuardEvent::PolicySet { policy: policy() },
        GuardEvent::PausedSet { paused: true },
        GuardEvent::AgentSet { agent: BOB },
        GuardEvent::ApproverSet { approver: ALICE },
        GuardEvent::RegistrySet {
            registry: ContractAddress::new(12802, 0),
        },
        GuardEvent::Cancelled {
            request_id: 6,
            reason: CancelReason::RegistryChanged,
        },
        GuardEvent::Initialized {
            owner: ALICE,
            agent: BOB,
            approver: AccountAddress([0x33; 32]),
            registry: ContractAddress::new(12802, 0),
            policy: policy(),
        },
    ];
    let Type::Enum(variants) = &ty else {
        panic!("events are an enum: {ty:?}")
    };
    assert_eq!(variants.len(), all.len(), "one of each event here");
    for (tag, event) in all.iter().enumerate() {
        let bytes = to_bytes(event);
        assert_eq!(usize::from(bytes[0]), tag, "{event:?}");
        let value = round_trip(&ty, &bytes);
        assert!(value.get(&variants[tag].0).is_some(), "{value}");
    }
}

/// Every `Error`, in declaration order (the order of their tags and codes).
fn all_errors() -> Vec<Error> {
    vec![
        Error::ParseParams,
        Error::LogFailed,
        Error::NotAgent,
        Error::NotApprover,
        Error::NotOwner,
        Error::NotOwnerOrApprover,
        Error::ZeroAmount,
        Error::AlreadyExpired,
        Error::ExpiryTooFar,
        Error::InvalidPolicy,
        Error::InvalidRoles,
        Error::NoSuchRequest,
        Error::PayloadMismatch,
        Error::Paused,
        Error::CannotAfford,
        Error::RegistryUnavailable,
        Error::TransferFailed,
        Error::Overflow,
    ]
}

#[test]
fn every_error_round_trips_and_none_is_missing() {
    let s = schema();
    let all = all_errors();
    for name in declared_entrypoints() {
        let ty = s.get_receive_error_schema(CONTRACT, &name).unwrap();
        let Type::Enum(variants) = &ty else {
            panic!("{name}: errors are an enum")
        };
        assert_eq!(variants.len(), all.len(), "{name}");
        for (tag, e) in all.iter().enumerate() {
            let bytes = to_bytes(e);
            assert_eq!(usize::from(bytes[0]), tag, "{e:?}");
            round_trip(&ty, &bytes);
        }
    }
}

const VECTORS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../vectors/client.json");

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// One value's bytes and its JSON, read through the schema type.
fn vector(case: &str, entrypoint: &str, ty: &Type, bytes: &[u8]) -> serde_json::Value {
    json!({
        "case": case,
        "entrypoint": entrypoint,
        "json": round_trip(ty, bytes),
        "hex": hex(bytes),
    })
}

/// `vectors/client.json`: what the agent's tools send and read, as the
/// contract's own types serialize it and as its schema writes it in JSON.
/// The client's tests (`client/test/ccd-guard.test.ts`) encode each `json`
/// with `@concordium/web-sdk` and the committed schema and expect `hex`, and
/// decode each `hex` back to `json`. They also recompute each payload hash.
#[test]
fn the_client_vectors_are_current() {
    use sha2::Digest;
    let s = schema();
    let param = |name: &str| s.get_receive_param_schema(CONTRACT, name).unwrap();
    let rv = |name: &str| s.get_receive_return_value_schema(CONTRACT, name).unwrap();
    let err = |name: &str| s.get_receive_error_schema(CONTRACT, name).unwrap();
    let pay_of = |p: &PaymentPayload| PayParams {
        payee_agent: p.payee_agent,
        pay_to: p.pay_to,
        amount: p.amount,
        reference: p.reference,
        expires_at: p.expires_at,
    };
    let typical = payload();
    // Every field at its largest, and a reference that isn't one byte
    // repeated, so a reversed or shifted array shows.
    let largest = PaymentPayload {
        request_id: u64::MAX,
        payee_agent: AgentTokenId(u64::MAX),
        pay_to: AccountAddress([0xff; 32]),
        amount: Amount::from_micro_ccd(u64::MAX),
        reference: core::array::from_fn(|i| i as u8),
        expires_at: Timestamp::from_timestamp_millis(253_402_300_799_999),
    };
    // A request id past 2^53, where a JSON number read as a float changes;
    // milliseconds in the expiry; agent 256, where byte order shows.
    let above_2_53 = PaymentPayload {
        request_id: (1 << 53) + 1,
        payee_agent: AgentTokenId(256),
        pay_to: ALICE,
        amount: Amount::from_micro_ccd(1),
        reference: [0; 32],
        expires_at: Timestamp::from_timestamp_millis(1_795_003_600_123),
    };
    let parameters = vec![
        vector(
            "agent 5",
            "pay",
            &param("pay"),
            &to_bytes(&pay_of(&typical)),
        ),
        vector(
            "largest",
            "pay",
            &param("pay"),
            &to_bytes(&pay_of(&largest)),
        ),
        vector(
            "agent 256, 1 microCCD, milliseconds",
            "pay",
            &param("pay"),
            &to_bytes(&pay_of(&above_2_53)),
        ),
        vector("agent 5", "approve", &param("approve"), &to_bytes(&typical)),
        vector("largest", "approve", &param("approve"), &to_bytes(&largest)),
        vector(
            "request id above 2^53",
            "approve",
            &param("approve"),
            &to_bytes(&above_2_53),
        ),
        vector(
            "request 258",
            "reject",
            &param("reject"),
            &to_bytes(&258u64),
        ),
        vector(
            "request 258",
            "viewPending",
            &param("viewPending"),
            &to_bytes(&258u64),
        ),
    ];
    let outcomes = [
        (
            "Refused",
            Outcome::Refused {
                request_id: 1,
                reason: RefusalReason::PayToNotAgentWallet,
            },
        ),
        (
            "Held",
            Outcome::Held {
                request_id: (1 << 53) + 1,
                reason: HoldReason::AboveThreshold,
                payload_hash: core::array::from_fn(|i| 255 - i as u8),
            },
        ),
        (
            "Paid",
            Outcome::Paid {
                request_id: 3,
                to: BOB,
                amount: Amount::from_micro_ccd(1_500_000),
            },
        ),
        ("Expired", Outcome::Expired { request_id: 4 }),
    ];
    let mut return_values = Vec::new();
    for name in ["pay", "approve"] {
        for (case, o) in &outcomes {
            return_values.push(vector(case, name, &rv(name), &to_bytes(o)));
        }
    }
    let pending = Pending {
        payload: above_2_53.clone(),
        reason: HoldReason::DailyCap,
        held_at: Timestamp::from_timestamp_millis(1_795_000_000_000),
    };
    return_values.push(vector(
        "held, request id above 2^53",
        "viewPending",
        &rv("viewPending"),
        &to_bytes(&Some(pending)),
    ));
    return_values.push(vector(
        "none",
        "viewPending",
        &rv("viewPending"),
        &to_bytes(&None::<Pending>),
    ));
    // What `csg-approve list` reads: ids in numeric order, one past 2^53.
    return_values.push(vector(
        "three, one above 2^53",
        "pendingIds",
        &rv("pendingIds"),
        &to_bytes(&vec![0u64, 256, (1 << 53) + 1]),
    ));
    return_values.push(vector(
        "none",
        "pendingIds",
        &rv("pendingIds"),
        &to_bytes(&Vec::<u64>::new()),
    ));
    // What the `pay` tool checks before it starts: whose agent, which
    // registry, paused or not.
    let config = ConfigView {
        owner: ALICE,
        agent: BOB,
        approver: AccountAddress([0x33; 32]),
        registry: ContractAddress::new(12802, 0),
        policy: policy(),
        paused: false,
        next_request_id: 259,
        pending_count: 2,
        window_spent: Amount::from_micro_ccd(1_500_000),
    };
    let config_largest = ConfigView {
        owner: AccountAddress([0xff; 32]),
        agent: AccountAddress(core::array::from_fn(|i| i as u8)),
        approver: AccountAddress([0xfe; 32]),
        registry: ContractAddress::new(u64::MAX, u64::MAX),
        policy: Policy {
            per_payment_max: Amount::from_micro_ccd(u64::MAX),
            daily_max: Amount::from_micro_ccd(u64::MAX),
            approval_above: Amount::from_micro_ccd(u64::MAX),
        },
        paused: true,
        next_request_id: u64::MAX,
        pending_count: u32::MAX,
        window_spent: Amount::from_micro_ccd(u64::MAX),
    };
    return_values.push(vector("typical", "view", &rv("view"), &to_bytes(&config)));
    return_values.push(vector(
        "paused, largest",
        "view",
        &rv("view"),
        &to_bytes(&config_largest),
    ));
    let errors: Vec<_> = [
        ("NotAgent", Error::NotAgent),
        ("ExpiryTooFar", Error::ExpiryTooFar),
        ("Paused", Error::Paused),
    ]
    .iter()
    .map(|(case, e)| vector(case, "pay", &err("pay"), &to_bytes(e)))
    .collect();
    // A failed transaction's summary carries only the reject code, not the
    // error's bytes: the tool names the error from these.
    let reject_codes: Vec<_> = all_errors()
        .into_iter()
        .map(|e| {
            json!({
                "error": format!("{e:?}"),
                "code": concordium_std::Reject::from(e).error_code.get(),
            })
        })
        .collect();
    // sha256(PAYLOAD_DOMAIN ‖ guard address ‖ payload): guard.rs checks the
    // contract's `payloadHash` against the same formula.
    let hash_of = |guard: &ContractAddress, p: &PaymentPayload| -> [u8; 32] {
        let mut bytes = ccd_spend_guard::PAYLOAD_DOMAIN.to_vec();
        bytes.extend(to_bytes(guard));
        bytes.extend(to_bytes(p));
        sha2::Sha256::digest(&bytes).into()
    };
    // A submitted transaction carries no return value, only events: the
    // `pay` tool reads its outcome from these. The Held one carries the true
    // hash of `above_2_53` at guard <1,7>, so the tool's own check passes.
    let ev = s.get_event_schema(CONTRACT).unwrap();
    let events: Vec<_> = [
        (
            "Refused",
            GuardEvent::Refused {
                request_id: 1,
                payee_agent: typical.payee_agent,
                pay_to: typical.pay_to,
                amount: typical.amount,
                reason: RefusalReason::PayeeRevoked,
            },
        ),
        (
            "Held, request id above 2^53",
            GuardEvent::Held {
                request_id: above_2_53.request_id,
                payee_agent: above_2_53.payee_agent,
                pay_to: above_2_53.pay_to,
                amount: above_2_53.amount,
                reason: HoldReason::AboveThreshold,
                payload_hash: hash_of(&ContractAddress::new(1, 7), &above_2_53),
            },
        ),
        (
            "Paid",
            GuardEvent::Paid {
                request_id: typical.request_id,
                payee_agent: typical.payee_agent,
                pay_to: typical.pay_to,
                amount: typical.amount,
                reference: typical.reference,
                mode: PayMode::Autonomous,
            },
        ),
        (
            "Paid, approved",
            GuardEvent::Paid {
                request_id: typical.request_id,
                payee_agent: typical.payee_agent,
                pay_to: typical.pay_to,
                amount: typical.amount,
                reference: typical.reference,
                mode: PayMode::Approved,
            },
        ),
        ("Expired", GuardEvent::Expired { request_id: 4 }),
        (
            "Rejected",
            GuardEvent::Rejected {
                request_id: 258,
                by: ALICE,
            },
        ),
        (
            "Deposited",
            GuardEvent::Deposited {
                from: Address::Account(ALICE),
                amount: Amount::from_ccd(1),
            },
        ),
        // The rest are what only the record export reads (ccd-record.ts):
        // one of each, with values whose byte order shows.
        (
            "Deposited, from a contract",
            GuardEvent::Deposited {
                from: Address::Contract(ContractAddress::new(256, 1)),
                amount: Amount::from_micro_ccd(258),
            },
        ),
        (
            "Withdrawn",
            GuardEvent::Withdrawn {
                to: BOB,
                amount: Amount::from_micro_ccd(u64::MAX),
            },
        ),
        (
            "PolicySet",
            GuardEvent::PolicySet {
                policy: Policy {
                    per_payment_max: Amount::from_micro_ccd(3_000_001),
                    daily_max: Amount::from_micro_ccd(10_000_256),
                    approval_above: Amount::from_micro_ccd(2_000_000),
                },
            },
        ),
        ("PausedSet", GuardEvent::PausedSet { paused: true }),
        ("PausedSet, false", GuardEvent::PausedSet { paused: false }),
        ("AgentSet", GuardEvent::AgentSet { agent: BOB }),
        ("ApproverSet", GuardEvent::ApproverSet { approver: ALICE }),
        (
            "RegistrySet",
            GuardEvent::RegistrySet {
                registry: ContractAddress::new(12802, 258),
            },
        ),
        (
            "Cancelled, agent changed",
            GuardEvent::Cancelled {
                request_id: (1 << 53) + 1,
                reason: CancelReason::AgentChanged,
            },
        ),
        (
            "Cancelled, registry changed",
            GuardEvent::Cancelled {
                request_id: 7,
                reason: CancelReason::RegistryChanged,
            },
        ),
        (
            "Initialized",
            GuardEvent::Initialized {
                owner: ALICE,
                agent: BOB,
                approver: AccountAddress(core::array::from_fn(|i| i as u8)),
                registry: ContractAddress::new(u64::MAX, 1),
                policy: policy(),
            },
        ),
    ]
    .iter()
    .map(|(case, e)| vector(case, "event", &ev, &to_bytes(e)))
    .collect();
    let hashes: Vec<_> = [
        ("agent 5", ContractAddress::new(12900, 0), &typical),
        (
            "largest",
            ContractAddress::new(u64::MAX, u64::MAX),
            &largest,
        ),
        (
            "request id above 2^53",
            ContractAddress::new(1, 7),
            &above_2_53,
        ),
    ]
    .iter()
    .map(|(case, guard, p)| {
        json!({
            "case": case,
            "guard": {"index": guard.index, "subindex": guard.subindex},
            "payload": round_trip(&param("approve"), &to_bytes(*p)),
            "hash": hex(&hash_of(guard, p)),
        })
    })
    .collect();
    let built = serde_json::to_string_pretty(&json!({
        "about": "Written by concordium/guard/tests/schema.rs from the guard's types \
                  and its schema; regenerate with UPDATE_VECTORS=1. The client's tests \
                  encode each `json` with @concordium/web-sdk and the committed schema \
                  and expect `hex`, decode each `hex` back to `json` (events through \
                  the schema's event type), and recompute each payload hash.",
        "contract": CONTRACT,
        "parameters": parameters,
        "return_values": return_values,
        "errors": errors,
        "events": events,
        "reject_codes": reject_codes,
        "payload_hashes": hashes,
    }))
    .unwrap()
        + "\n";
    if std::env::var_os("UPDATE_VECTORS").is_some() {
        std::fs::write(VECTORS, &built).unwrap();
    }
    let committed = std::fs::read_to_string(VECTORS).unwrap_or_default();
    assert!(
        committed == built,
        "the client vectors changed: run `tools/clean env UPDATE_VECTORS=1 \
         scripts/ccd-test.sh --offline --locked` and commit vectors/client.json"
    );
}
