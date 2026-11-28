extern crate std;

use super::*;
use std::{string::ToString, vec, vec::Vec};

const VECTORS: &str = include_str!("../../vectors/agentof-testnet.txt");
const OWNER: &str = "5b22021a5a27dc3a25d9cde2887e208f818b5a55dcfc6b2c3c0271634ab331c9";
/// Our demo seller, agent 1491 (registered 25 Nov).
const SELLER: &str = "18ae8ffa061cf2550d441c836211b5e25dc205668a1381a77a4c1e43c3e0fa2c";

fn hex(s: &str) -> Vec<u8> {
    assert!(s.len().is_multiple_of(2), "odd hex length");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex"))
        .collect()
}

fn account(s: &str) -> AccountAddress {
    AccountAddress(hex(s).try_into().expect("32 bytes"))
}

fn vectors() -> Vec<(u64, Vec<u8>)> {
    VECTORS
        .lines()
        .filter(|l| !l.starts_with('#') && !l.trim().is_empty())
        .map(|l| {
            let (id, h) = l.split_once(' ').expect("id and hex");
            (id.parse().expect("id"), hex(h))
        })
        .collect()
}

fn vector(id: u64) -> Vec<u8> {
    vectors()
        .into_iter()
        .find(|(i, _)| *i == id)
        .map(|(_, b)| b)
        .expect("vector present")
}

#[test]
fn every_testnet_answer_round_trips_byte_for_byte() {
    let all = vectors();
    assert_eq!(all.len(), 9);
    for (id, bytes) in all {
        let parsed = parse_agent_of(&bytes).unwrap_or_else(|_| panic!("id {id} parses"));
        assert_eq!(
            to_bytes(&parsed),
            bytes,
            "id {id} re-serializes to the same bytes"
        );
        if let Some(view) = parsed {
            assert_eq!(
                view.token_id,
                AgentTokenId(id),
                "id {id} answers for itself"
            );
        }
    }
}

#[test]
fn testnet_answers_mean_what_the_vector_file_says() {
    let owner = account(OWNER);
    let v = |id| parse_agent_of(&vector(id)).unwrap();

    let a0 = v(0).unwrap();
    assert_eq!(a0.status, AgentStatus::Active);
    assert_eq!(a0.agent_wallet, Some(owner));
    assert_eq!(a0.external_reference, None);

    let a5 = v(5).unwrap();
    let ext = a5.external_reference.expect("CIS-8 reference");
    // The testnet CIS-8 registry.
    assert_eq!(ext.contract_address, ContractAddress::new(12801, 0));
    let ExternalRefKind::Cis8(key) = ext.kind else {
        panic!("Cis8")
    };
    assert_eq!(key.namespace, "eip155:1");
    assert_eq!(key.key_type, "secp256k1-uncompressed");
    assert_eq!(key.key.len(), 65);

    // The case the guard must not get wrong: revoked, wallet still set.
    let a11 = v(11).unwrap();
    assert_eq!(a11.status, AgentStatus::Revoked);
    assert!(a11.agent_wallet.is_some());
    assert!(a11.revoked_at.is_some());
    // Its agent_uri is a <script> tag: registry strings are untrusted text.
    assert!(a11.agent_uri.as_deref().unwrap().starts_with("<script"));

    let a48 = v(48).unwrap();
    assert_eq!((a48.status, a48.agent_wallet), (AgentStatus::Revoked, None));

    let a53 = v(53).unwrap();
    assert_eq!((a53.status, a53.agent_wallet), (AgentStatus::Active, None));
    assert_eq!(a53.on_chain_metadata.len(), 3);

    assert_eq!(v(174).unwrap().on_chain_metadata.len(), 6);
    assert_eq!(v(999999), None);

    // Our demo seller: active, its own wallet, and only a name.
    let a1491 = v(1491).unwrap();
    assert_eq!(a1491.status, AgentStatus::Active);
    assert_eq!(a1491.agent_wallet, Some(a1491.owner_account));
    assert_eq!(a1491.agent_uri, None);
    assert_eq!(
        a1491.on_chain_metadata,
        vec![MetadataEntry {
            key: "name".into(),
            value: b"concordium-spend-guard demo seller".to_vec(),
        }]
    );

    // Our demo buyer: the owner's, the owner's wallet, its card's URI and hash.
    let a1552 = v(1552).unwrap();
    assert_eq!(a1552.status, AgentStatus::Active);
    assert_eq!(a1552.agent_wallet, Some(a1552.owner_account));
    assert_eq!(
        a1552.agent_uri.as_deref(),
        Some(
            "https://raw.githubusercontent.com/vendrell46/concordium-spend-guard/3256471c79b77f5beb1b261826ec6520bb289393/concordium/agents/buyer.json"
        )
    );
    assert_eq!(
        a1552.metadata_hash,
        Some(
            hex("8a14ea1d8cea43d2f0bb935f062cb5632d60d618a9f94333f775807e26817374")
                .try_into()
                .unwrap()
        )
    );
    assert_eq!(
        a1552.on_chain_metadata[0].value,
        b"concordium-spend-guard demo buyer".to_vec()
    );
}

#[test]
fn the_payee_rule_on_testnet_answers() {
    let owner = account(OWNER);
    let other = AccountAddress([7; 32]);
    let check = |id: u64, pay_to: &AccountAddress| {
        let view = parse_agent_of(&vector(id)).unwrap();
        check_payee(view.as_ref(), AgentTokenId(id), pay_to)
    };
    assert_eq!(check(0, &owner), PayeeCheck::Pays);
    assert_eq!(check(0, &other), PayeeCheck::NotAgentWallet);
    assert_eq!(check(11, &owner), PayeeCheck::Revoked);
    assert_eq!(check(48, &owner), PayeeCheck::Revoked);
    assert_eq!(check(53, &owner), PayeeCheck::NoWallet);
    assert_eq!(check(999999, &owner), PayeeCheck::NotRegistered);
    assert_eq!(check(1491, &account(SELLER)), PayeeCheck::Pays);
    assert_eq!(check(1491, &owner), PayeeCheck::NotAgentWallet);
    // An answer for another agent is never taken as this agent's.
    let a0 = parse_agent_of(&vector(0)).unwrap();
    assert_eq!(
        check_payee(a0.as_ref(), AgentTokenId(1), &owner),
        PayeeCheck::WrongAgent
    );
}

#[test]
fn malformed_answers_are_errors_not_guesses() {
    let good = vector(0);
    // Empty, truncated, and one trailing byte.
    assert!(parse_agent_of(&[]).is_err());
    assert!(parse_agent_of(&good[..good.len() - 1]).is_err());
    let mut long = good.clone();
    long.push(0);
    assert!(parse_agent_of(&long).is_err());
    // An option tag that is neither 0 nor 1 (nor the 08 a bare view starts
    // with).
    assert!(parse_agent_of(&[2]).is_err());
    assert!(parse_agent_of(&[8]).is_err());
    // The spec's bare AgentView reads as the same agent.
    assert_eq!(
        parse_agent_of(&good[1..]).unwrap(),
        parse_agent_of(&good).unwrap()
    );
    // A token id with a length other than 8 (the registry rejects these too).
    let mut short_id = good.clone();
    short_id[1] = 4;
    assert!(parse_agent_of(&short_id).is_err());
    // A status that is neither Active nor Revoked.
    let a0 = parse_agent_of(&good).unwrap().unwrap();
    let status_at = good.len() - (1 + 8 + 1 + 1 + 4);
    assert_eq!(good[status_at], 0, "status byte located");
    let mut bad_status = good.clone();
    bad_status[status_at] = 2;
    assert!(parse_agent_of(&bad_status).is_err());
    // An external reference kind the types don't know.
    let mut with_ref = a0.clone();
    with_ref.external_reference = Some(ExternalReference {
        contract_address: ContractAddress::new(1, 0),
        kind: ExternalRefKind::Cis10(ExternalKey {
            namespace: "a".to_string(),
            key_type: "b".to_string(),
            key: Vec::from([1u8]),
        }),
    });
    let mut bytes = to_bytes(&Some(with_ref.clone()));
    assert_eq!(parse_agent_of(&bytes).unwrap(), Some(with_ref));
    let kind_at = 1 + 9 + 32 + (1 + 4 + a0.agent_uri.as_ref().unwrap().len()) + 33 + 1 + 16;
    assert_eq!(bytes[kind_at], 1, "Cis10 tag located");
    bytes[kind_at] = 2;
    assert!(parse_agent_of(&bytes).is_err());
}
