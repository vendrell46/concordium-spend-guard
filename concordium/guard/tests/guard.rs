//! The guard and the mock registry as wasm, on Concordium's test chain.
//! Build both first: `scripts/ccd-test.sh` does.
//!
//! Each `registry_*` test is the agent-money-corpus case of the same name
//! (`cases/payee/REGISTRY_*`).

use ccd_spend_guard::{
    Error, GuardEvent, HoldReason, MAX_PENDING, Outcome, PAYLOAD_DOMAIN, PayMode, PayParams,
    PaymentPayload, Pending, Policy, RefusalReason, SLOT_MS, WINDOW_SLOTS, WithdrawParams,
};
use cis8004_mock::{Mode, RegisterParam, RevokeParam, SetAgentWalletParam, TransferParam};
use concordium_smart_contract_testing::*;
use concordium_std::{Deserial, Serial};
use registry_view::AgentTokenId;

const WASM_DIR: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../target/wasm32v1-none/release"
);
const VECTORS: &str = include_str!("../../vectors/agentof-testnet.txt");

const OWNER: AccountAddress = AccountAddress([1; 32]);
const AGENT: AccountAddress = AccountAddress([2; 32]);
const APPROVER: AccountAddress = AccountAddress([3; 32]);
const SELLER: AccountAddress = AccountAddress([4; 32]);
const SELLER2: AccountAddress = AccountAddress([5; 32]);
const MALLORY: AccountAddress = AccountAddress([6; 32]);
const NEW_OWNER: AccountAddress = AccountAddress([7; 32]);
const SELLER_NEW_WALLET: AccountAddress = AccountAddress([8; 32]);
const REG_ADMIN: AccountAddress = AccountAddress([9; 32]);

const START_MS: u64 = 1_795_000_000_000;
const HOUR: u64 = 3_600_000;
const SELLER_AGENT: AgentTokenId = AgentTokenId(0);
const SELLER2_AGENT: AgentTokenId = AgentTokenId(1);
const ENERGY: Energy = Energy { energy: 100_000 };

fn ccd(n: u64) -> Amount {
    Amount::from_ccd(n)
}

fn policy() -> Policy {
    Policy {
        per_payment_max: ccd(100),
        daily_max: ccd(120),
        approval_above: ccd(50),
    }
}

struct World {
    chain: Chain,
    guard: ContractAddress,
    registry: ContractAddress,
    guard_mod: ModuleReference,
}

fn deploy(chain: &mut Chain, file: &str) -> ModuleReference {
    let module = module_load_v1_raw(format!("{WASM_DIR}/{file}"))
        .unwrap_or_else(|e| panic!("{file}: build it first with scripts/ccd-test.sh ({e})"));
    chain
        .module_deploy_v1(Signer::with_one_key(), OWNER, module)
        .expect("module deploys (passes the chain's validation)")
        .module_reference
}

impl World {
    fn new() -> Self {
        let mut chain = Chain::new_with_time(Timestamp::from_timestamp_millis(START_MS));
        for acc in [
            OWNER,
            AGENT,
            APPROVER,
            SELLER,
            SELLER2,
            MALLORY,
            NEW_OWNER,
            SELLER_NEW_WALLET,
            REG_ADMIN,
        ] {
            chain.create_account(Account::new(acc, ccd(10_000)));
        }
        let mock = deploy(&mut chain, "cis8004_mock.wasm");
        let guard_mod = deploy(&mut chain, "ccd_spend_guard.wasm");
        let registry = chain
            .contract_init(
                Signer::with_one_key(),
                REG_ADMIN,
                ENERGY,
                InitContractPayload {
                    mod_ref: mock,
                    init_name: OwnedContractName::new_unchecked("init_cis8004_mock".into()),
                    param: OwnedParameter::empty(),
                    amount: Amount::zero(),
                },
            )
            .expect("mock registry")
            .contract_address;
        let mut w = World {
            chain,
            guard: ContractAddress::new(u64::MAX, 0),
            registry,
            guard_mod,
        };
        w.guard = w.new_guard(registry);
        assert_eq!(w.register(SELLER, Some(SELLER)), SELLER_AGENT);
        assert_eq!(w.register(SELLER2, Some(SELLER2)), SELLER2_AGENT);
        w.update(OWNER, w.guard, "deposit", &(), ccd(1_000))
            .expect("deposit");
        w
    }

    fn new_guard(&mut self, registry: ContractAddress) -> ContractAddress {
        self.try_new_guard(OWNER, AGENT, APPROVER, registry, policy())
            .expect("guard")
    }

    fn try_new_guard(
        &mut self,
        owner: AccountAddress,
        agent: AccountAddress,
        approver: AccountAddress,
        registry: ContractAddress,
        policy: Policy,
    ) -> Result<ContractAddress, ContractInitError> {
        self.chain
            .contract_init(
                Signer::with_one_key(),
                owner,
                ENERGY,
                InitContractPayload {
                    mod_ref: self.guard_mod,
                    init_name: OwnedContractName::new_unchecked("init_ccd_spend_guard".into()),
                    param: OwnedParameter::from_serial(&ccd_spend_guard::InitParams {
                        agent,
                        approver,
                        registry,
                        policy,
                    })
                    .unwrap(),
                    amount: Amount::zero(),
                },
            )
            .map(|ok| ok.contract_address)
    }

    fn update<P: Serial>(
        &mut self,
        sender: AccountAddress,
        to: ContractAddress,
        entrypoint: &str,
        param: &P,
        amount: Amount,
    ) -> Result<ContractInvokeSuccess, ContractInvokeError> {
        let name = if to != self.registry {
            "ccd_spend_guard"
        } else {
            "cis8004_mock"
        };
        self.chain.contract_update(
            Signer::with_one_key(),
            sender,
            Address::Account(sender),
            ENERGY,
            UpdateContractPayload {
                address: to,
                receive_name: OwnedReceiveName::new_unchecked(format!("{name}.{entrypoint}")),
                message: OwnedParameter::from_serial(param).unwrap(),
                amount,
            },
        )
    }

    fn view<P: Serial, R: Deserial>(&self, entrypoint: &str, param: &P) -> R {
        self.chain
            .contract_invoke(
                OWNER,
                Address::Account(OWNER),
                ENERGY,
                UpdateContractPayload {
                    address: self.guard,
                    receive_name: OwnedReceiveName::new_unchecked(format!(
                        "ccd_spend_guard.{entrypoint}"
                    )),
                    message: OwnedParameter::from_serial(param).unwrap(),
                    amount: Amount::zero(),
                },
            )
            .expect("view")
            .parse_return_value()
            .expect("view parses")
    }

    fn register(&mut self, owner: AccountAddress, wallet: Option<AccountAddress>) -> AgentTokenId {
        let reg = self.registry;
        self.update(
            owner,
            reg,
            "register",
            &RegisterParam {
                agent_uri: Some("https://example.test/agent-card.json".into()),
                external_reference: None,
                agent_wallet: wallet,
            },
            Amount::zero(),
        )
        .expect("register")
        .parse_return_value()
        .unwrap()
    }

    fn registry_do<P: Serial>(&mut self, sender: AccountAddress, entrypoint: &str, param: &P) {
        let reg = self.registry;
        self.update(sender, reg, entrypoint, param, Amount::zero())
            .unwrap_or_else(|e| panic!("registry {entrypoint}: {:?}", e.kind));
    }

    fn set_mode(&mut self, mode: Mode) {
        self.registry_do(REG_ADMIN, "setMode", &mode);
    }

    fn now(&self) -> Timestamp {
        self.chain.block_time()
    }

    fn params(&self, agent: AgentTokenId, to: AccountAddress, amount: Amount) -> PayParams {
        PayParams {
            payee_agent: agent,
            pay_to: to,
            amount,
            reference: [0xab; 32],
            expires_at: Timestamp::from_timestamp_millis(self.now().timestamp_millis() + HOUR),
        }
    }

    fn pay_as(
        &mut self,
        sender: AccountAddress,
        p: &PayParams,
    ) -> Result<(Outcome, Vec<GuardEvent>), ContractInvokeError> {
        let g = self.guard;
        self.update(sender, g, "pay", p, Amount::zero())
            .map(|ok| (ok.parse_return_value().unwrap(), events(&ok)))
    }

    fn pay(&mut self, agent: AgentTokenId, to: AccountAddress, amount: Amount) -> Outcome {
        let p = self.params(agent, to, amount);
        self.pay_as(AGENT, &p).expect("pay").0
    }

    fn approve_as(
        &mut self,
        sender: AccountAddress,
        payload: &PaymentPayload,
    ) -> Result<(Outcome, Vec<GuardEvent>), ContractInvokeError> {
        let g = self.guard;
        self.update(sender, g, "approve", payload, Amount::zero())
            .map(|ok| (ok.parse_return_value().unwrap(), events(&ok)))
    }

    /// Pays an amount that must be held, and returns the stored payload.
    fn hold(&mut self, agent: AgentTokenId, to: AccountAddress, amount: Amount) -> PaymentPayload {
        let o = self.pay(agent, to, amount);
        held(self, &o)
    }

    fn pending(&self, id: u64) -> Option<Pending> {
        self.view("viewPending", &id)
    }

    fn config(&self) -> ccd_spend_guard::ConfigView {
        self.view("view", &())
    }

    fn balance(&self, acc: AccountAddress) -> Amount {
        self.chain.account_balance_available(acc).unwrap()
    }

    fn guard_balance(&self) -> Amount {
        self.chain.contract_balance(self.guard).unwrap()
    }
}

fn events(ok: &ContractInvokeSuccess) -> Vec<GuardEvent> {
    ok.events()
        .flat_map(|(_, evs)| {
            evs.iter()
                .map(|e| e.parse::<GuardEvent>().expect("event parses"))
        })
        .collect()
}

fn code(e: Error) -> i32 {
    concordium_std::Reject::from(e).error_code.get()
}

fn init_code(err: &ContractInitError) -> Option<i32> {
    match &err.kind {
        ContractInitErrorKind::ExecutionError {
            error: InitExecutionError::Reject { reason, .. },
            ..
        } => Some(*reason),
        _ => None,
    }
}

fn rejected_with(r: Result<impl std::fmt::Debug, ContractInvokeError>, e: Error) {
    match r {
        Ok(v) => panic!("expected reject {e:?}, got {v:?}"),
        Err(err) => assert_eq!(err.reject_code(), Some(code(e)), "{:?}", err.kind),
    }
}

fn refused(o: &Outcome) -> RefusalReason {
    match o {
        Outcome::Refused { reason, .. } => *reason,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

fn held(w: &World, o: &Outcome) -> PaymentPayload {
    let Outcome::Held { request_id, .. } = o else {
        panic!("expected held, got {o:?}")
    };
    w.pending(*request_id).expect("stored").payload
}

// ---------- the eight registry cases ----------

#[test]
fn registry_wallet_pays() {
    let mut w = World::new();
    let (s1, s2) = (w.balance(SELLER), w.balance(SELLER2));
    let (o, ev) = w
        .pay_as(AGENT, &w.params(SELLER_AGENT, SELLER, ccd(10)))
        .unwrap();
    assert_eq!(
        o,
        Outcome::Paid {
            request_id: 0,
            to: SELLER,
            amount: ccd(10)
        }
    );
    assert!(matches!(
        ev[..],
        [GuardEvent::Paid {
            request_id: 0,
            mode: PayMode::Autonomous,
            reference,
            ..
        }] if reference == [0xab; 32]
    ));
    assert!(matches!(
        w.pay(SELLER2_AGENT, SELLER2, ccd(10)),
        Outcome::Paid { .. }
    ));
    assert_eq!(w.balance(SELLER), s1 + ccd(10));
    assert_eq!(w.balance(SELLER2), s2 + ccd(10));
    assert_eq!(w.guard_balance(), ccd(980));
    assert_eq!(w.config().window_spent, ccd(20));
}

#[test]
fn registry_agent_unknown() {
    let mut w = World::new();
    let (o, ev) = w
        .pay_as(AGENT, &w.params(AgentTokenId(99), SELLER, ccd(10)))
        .unwrap();
    assert_eq!(refused(&o), RefusalReason::PayeeNotRegistered);
    assert!(matches!(
        ev[..],
        [GuardEvent::Refused {
            reason: RefusalReason::PayeeNotRegistered,
            ..
        }]
    ));
    // The spec's way of saying it (reject -7200) means the same.
    w.set_mode(Mode::Spec);
    assert_eq!(
        refused(&w.pay(AgentTokenId(99), SELLER, ccd(10))),
        RefusalReason::PayeeNotRegistered
    );
    assert_eq!(w.guard_balance(), ccd(1_000));
}

#[test]
fn registry_agent_revoked() {
    let mut w = World::new();
    w.registry_do(
        SELLER,
        "revoke",
        &RevokeParam {
            token_id: SELLER_AGENT,
            reason: Some("compromised".into()),
        },
    );
    // revoke leaves the wallet set; the status is what refuses.
    assert_eq!(
        refused(&w.pay(SELLER_AGENT, SELLER, ccd(10))),
        RefusalReason::PayeeRevoked
    );
    assert_eq!(w.guard_balance(), ccd(1_000));
}

#[test]
fn registry_payto_not_agent_wallet() {
    let mut w = World::new();
    assert_eq!(
        refused(&w.pay(SELLER_AGENT, MALLORY, ccd(10))),
        RefusalReason::PayToNotAgentWallet
    );
    // Another registered agent's wallet is still the wrong wallet.
    assert_eq!(
        refused(&w.pay(SELLER_AGENT, SELLER2, ccd(10))),
        RefusalReason::PayToNotAgentWallet
    );
    assert_eq!(w.guard_balance(), ccd(1_000));
}

#[test]
fn registry_wallet_cleared() {
    let mut w = World::new();
    assert!(matches!(
        w.pay(SELLER_AGENT, SELLER, ccd(10)),
        Outcome::Paid { .. }
    ));
    w.registry_do(
        SELLER,
        "transfer",
        &TransferParam {
            token_id: SELLER_AGENT,
            to: NEW_OWNER,
        },
    );
    assert_eq!(
        refused(&w.pay(SELLER_AGENT, SELLER, ccd(10))),
        RefusalReason::PayeeHasNoWallet
    );
}

#[test]
fn registry_wallet_rebound() {
    let mut w = World::new();
    assert!(matches!(
        w.pay(SELLER_AGENT, SELLER, ccd(10)),
        Outcome::Paid { .. }
    ));
    w.registry_do(
        SELLER,
        "setAgentWallet",
        &SetAgentWalletParam {
            token_id: SELLER_AGENT,
            new_wallet: SELLER_NEW_WALLET,
        },
    );
    assert_eq!(
        refused(&w.pay(SELLER_AGENT, SELLER, ccd(10))),
        RefusalReason::PayToNotAgentWallet
    );
    let before = w.balance(SELLER_NEW_WALLET);
    assert!(matches!(
        w.pay(SELLER_AGENT, SELLER_NEW_WALLET, ccd(10)),
        Outcome::Paid { .. }
    ));
    assert_eq!(w.balance(SELLER_NEW_WALLET), before + ccd(10));
}

#[test]
fn registry_held_then_approved() {
    let mut w = World::new();
    let p = w.params(SELLER_AGENT, SELLER, ccd(60));
    let (o, ev) = w.pay_as(AGENT, &p).unwrap();
    let Outcome::Held {
        request_id,
        reason: HoldReason::AboveThreshold,
        payload_hash,
    } = o
    else {
        panic!("held: {o:?}")
    };
    assert!(matches!(ev[..], [GuardEvent::Held { .. }]));
    assert_eq!(w.guard_balance(), ccd(1_000), "nothing moves while held");
    let payload = held(&w, &o);
    assert_eq!(
        payload,
        PaymentPayload {
            request_id,
            payee_agent: p.payee_agent,
            pay_to: p.pay_to,
            amount: p.amount,
            reference: p.reference,
            expires_at: p.expires_at,
        }
    );
    let hash: [u8; 32] = w.view("payloadHash", &payload);
    assert_eq!(hash, payload_hash, "the approver's tool can recompute it");

    let before = w.balance(SELLER);
    let (o, ev) = w.approve_as(APPROVER, &payload).unwrap();
    assert!(matches!(o, Outcome::Paid { .. }));
    assert!(matches!(
        ev[..],
        [GuardEvent::Paid {
            mode: PayMode::Approved,
            ..
        }]
    ));
    assert_eq!(w.balance(SELLER), before + ccd(60));
    assert_eq!(w.pending(request_id), None);
    assert_eq!(w.config().pending_count, 0);
    // Approved spending doesn't use the agent's own window.
    assert_eq!(w.config().window_spent, Amount::zero());
    // Single use.
    rejected_with(w.approve_as(APPROVER, &payload), Error::NoSuchRequest);
}

#[test]
fn registry_revoked_while_held() {
    let mut w = World::new();
    let o = w.pay(SELLER_AGENT, SELLER, ccd(60));
    let payload = held(&w, &o);
    w.registry_do(
        SELLER,
        "revoke",
        &RevokeParam {
            token_id: SELLER_AGENT,
            reason: None,
        },
    );
    let (o, ev) = w.approve_as(APPROVER, &payload).unwrap();
    assert_eq!(refused(&o), RefusalReason::PayeeRevoked);
    assert!(matches!(
        ev[..],
        [GuardEvent::Refused {
            reason: RefusalReason::PayeeRevoked,
            ..
        }]
    ));
    assert_eq!(
        w.pending(payload.request_id),
        None,
        "a definite no removes it"
    );
    assert_eq!(w.guard_balance(), ccd(1_000));
}

#[test]
fn wallet_cleared_or_rebound_while_held() {
    let mut w = World::new();
    let a = w.hold(SELLER_AGENT, SELLER, ccd(60));
    let b = w.hold(SELLER2_AGENT, SELLER2, ccd(60));
    w.registry_do(
        SELLER,
        "transfer",
        &TransferParam {
            token_id: SELLER_AGENT,
            to: NEW_OWNER,
        },
    );
    w.registry_do(
        SELLER2,
        "setAgentWallet",
        &SetAgentWalletParam {
            token_id: SELLER2_AGENT,
            new_wallet: SELLER_NEW_WALLET,
        },
    );
    assert_eq!(
        refused(&w.approve_as(APPROVER, &a).unwrap().0),
        RefusalReason::PayeeHasNoWallet
    );
    assert_eq!(
        refused(&w.approve_as(APPROVER, &b).unwrap().0),
        RefusalReason::PayToNotAgentWallet
    );
    assert_eq!(w.guard_balance(), ccd(1_000));
}

// ---------- caps ----------

#[test]
fn above_per_payment_max_is_refused_outright() {
    let mut w = World::new();
    assert_eq!(
        refused(&w.pay(SELLER_AGENT, SELLER, ccd(101))),
        RefusalReason::AbovePerPaymentMax
    );
    // At the max it waits for a human instead.
    assert!(matches!(
        w.pay(SELLER_AGENT, SELLER, ccd(100)),
        Outcome::Held {
            reason: HoldReason::AboveThreshold,
            ..
        }
    ));
    // At the threshold it pays.
    assert!(matches!(
        w.pay(SELLER_AGENT, SELLER, ccd(50)),
        Outcome::Paid { .. }
    ));
}

#[test]
fn the_window_holds_what_would_pass_daily_max_and_rolls() {
    let mut w = World::new();
    for _ in 0..2 {
        assert!(matches!(
            w.pay(SELLER_AGENT, SELLER, ccd(50)),
            Outcome::Paid { .. }
        ));
    }
    // 100 spent; 20 more is exactly daily_max and pays; 1 micro more waits.
    assert!(matches!(
        w.pay(SELLER_AGENT, SELLER, ccd(20)),
        Outcome::Paid { .. }
    ));
    assert!(matches!(
        w.pay(SELLER_AGENT, SELLER, Amount::from_micro_ccd(1)),
        Outcome::Held {
            reason: HoldReason::DailyCap,
            ..
        }
    ));
    // Still inside the window 23 hours later.
    w.chain
        .tick_block_time(Duration::from_millis(23 * HOUR))
        .unwrap();
    assert!(matches!(
        w.pay(SELLER_AGENT, SELLER, ccd(1)),
        Outcome::Held { .. }
    ));
    // A full window after the spending slot, it has rolled off.
    w.chain
        .tick_block_time(Duration::from_millis(WINDOW_SLOTS * SLOT_MS - 23 * HOUR))
        .unwrap();
    assert_eq!(w.config().window_spent, Amount::zero());
    assert!(matches!(
        w.pay(SELLER_AGENT, SELLER, ccd(50)),
        Outcome::Paid { .. }
    ));
}

#[test]
fn too_many_pending_is_refused() {
    let mut w = World::new();
    for _ in 0..MAX_PENDING {
        assert!(matches!(
            w.pay(SELLER_AGENT, SELLER, ccd(60)),
            Outcome::Held { .. }
        ));
    }
    assert_eq!(
        refused(&w.pay(SELLER_AGENT, SELLER, ccd(60))),
        RefusalReason::TooManyPending
    );
    let first = held(
        &w,
        &Outcome::Held {
            request_id: 0,
            reason: HoldReason::AboveThreshold,
            payload_hash: [0; 32],
        },
    );
    w.update(
        APPROVER,
        w.guard,
        "reject",
        &first.request_id,
        Amount::zero(),
    )
    .unwrap();
    assert_eq!(w.config().pending_count, MAX_PENDING - 1);
    assert!(matches!(
        w.pay(SELLER_AGENT, SELLER, ccd(60)),
        Outcome::Held { .. }
    ));
}

#[test]
fn insufficient_balance_is_refused_and_held_waits() {
    let mut w = World::new();
    let g = w.guard;
    // Spend the guard down to 30 CCD with approved payments.
    let mut left = ccd(1_000);
    while left > ccd(30) {
        let amount = if left - ccd(30) >= ccd(100) {
            ccd(100)
        } else {
            left - ccd(30)
        };
        let o = w.pay(SELLER_AGENT, SELLER, amount);
        let payload = match o {
            Outcome::Held { .. } => held(&w, &o),
            Outcome::Paid { .. } => {
                left -= amount;
                continue;
            }
            other => panic!("{other:?}"),
        };
        w.approve_as(APPROVER, &payload).unwrap();
        left -= amount;
    }
    assert_eq!(w.guard_balance(), ccd(30));
    assert_eq!(
        refused(&w.pay(SELLER_AGENT, SELLER, ccd(40))),
        RefusalReason::InsufficientBalance
    );
    let payload = w.hold(SELLER_AGENT, SELLER, ccd(60));
    rejected_with(w.approve_as(APPROVER, &payload), Error::CannotAfford);
    assert!(
        w.pending(payload.request_id).is_some(),
        "it waits for a top-up"
    );
    w.update(OWNER, g, "deposit", &(), ccd(100)).unwrap();
    assert!(matches!(
        w.approve_as(APPROVER, &payload).unwrap().0,
        Outcome::Paid { .. }
    ));
}

// ---------- the approval ----------

#[test]
fn only_the_stored_payload_executes() {
    let mut w = World::new();
    let payload = w.hold(SELLER_AGENT, SELLER, ccd(60));
    let tampered = [
        PaymentPayload {
            amount: ccd(61),
            ..payload.clone()
        },
        PaymentPayload {
            pay_to: MALLORY,
            ..payload.clone()
        },
        PaymentPayload {
            payee_agent: SELLER2_AGENT,
            ..payload.clone()
        },
        PaymentPayload {
            reference: [0; 32],
            ..payload.clone()
        },
        PaymentPayload {
            expires_at: Timestamp::from_timestamp_millis(payload.expires_at.timestamp_millis() + 1),
            ..payload.clone()
        },
    ];
    for t in &tampered {
        rejected_with(w.approve_as(APPROVER, t), Error::PayloadMismatch);
    }
    rejected_with(
        w.approve_as(
            APPROVER,
            &PaymentPayload {
                request_id: 7,
                ..payload.clone()
            },
        ),
        Error::NoSuchRequest,
    );
    rejected_with(w.approve_as(AGENT, &payload), Error::NotApprover);
    rejected_with(w.approve_as(OWNER, &payload), Error::NotApprover);
    assert!(
        w.pending(payload.request_id).is_some(),
        "still there to reject"
    );
    assert!(matches!(
        w.approve_as(APPROVER, &payload).unwrap().0,
        Outcome::Paid { .. }
    ));
}

#[test]
fn an_approval_after_expiry_removes_the_request() {
    let mut w = World::new();
    let payload = w.hold(SELLER_AGENT, SELLER, ccd(60));
    w.chain
        .tick_block_time(Duration::from_millis(HOUR))
        .unwrap();
    let (o, ev) = w.approve_as(APPROVER, &payload).unwrap();
    assert_eq!(
        o,
        Outcome::Expired {
            request_id: payload.request_id
        }
    );
    assert_eq!(
        ev,
        [GuardEvent::Expired {
            request_id: payload.request_id
        }]
    );
    assert_eq!(w.pending(payload.request_id), None);
    assert_eq!(w.guard_balance(), ccd(1_000));
}

#[test]
fn reject_is_for_the_owner_and_the_approver() {
    let mut w = World::new();
    let g = w.guard;
    let a = w.hold(SELLER_AGENT, SELLER, ccd(60));
    let b = w.hold(SELLER_AGENT, SELLER, ccd(60));
    rejected_with(
        w.update(AGENT, g, "reject", &a.request_id, Amount::zero()),
        Error::NotOwnerOrApprover,
    );
    let ok = w
        .update(OWNER, g, "reject", &a.request_id, Amount::zero())
        .unwrap();
    assert_eq!(
        events(&ok),
        [GuardEvent::Rejected {
            request_id: a.request_id,
            by: OWNER
        }]
    );
    w.update(APPROVER, g, "reject", &b.request_id, Amount::zero())
        .unwrap();
    rejected_with(w.approve_as(APPROVER, &a), Error::NoSuchRequest);
    rejected_with(
        w.update(OWNER, g, "reject", &a.request_id, Amount::zero()),
        Error::NoSuchRequest,
    );
    assert_eq!(w.config().pending_count, 0);
}

// ---------- the agent's call ----------

#[test]
fn wrong_caller_or_input_rejects_and_records_nothing() {
    let mut w = World::new();
    let p = w.params(SELLER_AGENT, SELLER, ccd(10));
    for who in [OWNER, APPROVER, MALLORY, SELLER] {
        rejected_with(w.pay_as(who, &p), Error::NotAgent);
    }
    rejected_with(
        w.pay_as(
            AGENT,
            &PayParams {
                amount: Amount::zero(),
                ..p.clone()
            },
        ),
        Error::ZeroAmount,
    );
    rejected_with(
        w.pay_as(
            AGENT,
            &PayParams {
                expires_at: w.now(),
                ..p.clone()
            },
        ),
        Error::AlreadyExpired,
    );
    rejected_with(
        w.pay_as(
            AGENT,
            &PayParams {
                expires_at: Timestamp::from_timestamp_millis(
                    w.now().timestamp_millis() + 7 * 24 * HOUR + 1,
                ),
                ..p.clone()
            },
        ),
        Error::ExpiryTooFar,
    );
    assert_eq!(w.config().next_request_id, 0, "no id was used");
}

#[test]
fn paused_refuses_and_approvals_wait() {
    let mut w = World::new();
    let g = w.guard;
    let payload = w.hold(SELLER_AGENT, SELLER, ccd(60));
    rejected_with(
        w.update(APPROVER, g, "setPaused", &true, Amount::zero()),
        Error::NotOwner,
    );
    w.update(OWNER, g, "setPaused", &true, Amount::zero())
        .unwrap();
    assert_eq!(
        refused(&w.pay(SELLER_AGENT, SELLER, ccd(10))),
        RefusalReason::Paused
    );
    rejected_with(w.approve_as(APPROVER, &payload), Error::Paused);
    w.update(OWNER, g, "setPaused", &false, Amount::zero())
        .unwrap();
    assert!(matches!(
        w.approve_as(APPROVER, &payload).unwrap().0,
        Outcome::Paid { .. }
    ));
}

// ---------- a registry that misbehaves: refuse, never guess ----------

#[test]
fn a_broken_registry_refuses_every_payment() {
    let mut w = World::new();
    let cases: [(Mode, RefusalReason); 5] = [
        (Mode::Reject, RefusalReason::RegistryUnavailable),
        (Mode::Trap, RefusalReason::RegistryUnavailable),
        (Mode::Raw(vec![]), RefusalReason::RegistryUnreadable),
        (Mode::Raw(vec![2, 0, 0]), RefusalReason::RegistryUnreadable),
        (Mode::OffByOne, RefusalReason::RegistryWrongAgent),
    ];
    for (mode, reason) in cases {
        w.set_mode(mode.clone());
        assert_eq!(
            refused(&w.pay(SELLER_AGENT, SELLER, ccd(10))),
            reason,
            "{mode:?}"
        );
    }
    // A good answer with one byte too many is not read.
    w.set_mode(Mode::Deployed);
    let (_, mut bytes) = vector(0);
    bytes.push(0);
    w.set_mode(Mode::Raw(bytes));
    assert_eq!(
        refused(&w.pay(AgentTokenId(0), SELLER, ccd(10))),
        RefusalReason::RegistryUnreadable
    );
    assert_eq!(w.guard_balance(), ccd(1_000));

    // A registry address with no contract behind it.
    w.guard = w.new_guard(ContractAddress::new(999, 0));
    w.update(OWNER, w.guard, "deposit", &(), ccd(100)).unwrap();
    assert_eq!(
        refused(&w.pay(SELLER_AGENT, SELLER, ccd(10))),
        RefusalReason::RegistryUnavailable
    );
}

#[test]
fn a_registry_that_stops_answering_leaves_a_held_payment_waiting() {
    let mut w = World::new();
    let payload = w.hold(SELLER_AGENT, SELLER, ccd(60));
    w.set_mode(Mode::Reject);
    rejected_with(w.approve_as(APPROVER, &payload), Error::RegistryUnavailable);
    assert!(w.pending(payload.request_id).is_some());
    w.set_mode(Mode::Deployed);
    assert!(matches!(
        w.approve_as(APPROVER, &payload).unwrap().0,
        Outcome::Paid { .. }
    ));
}

#[test]
fn a_spec_shaped_registry_works_too() {
    let mut w = World::new();
    w.set_mode(Mode::Spec);
    assert!(matches!(
        w.pay(SELLER_AGENT, SELLER, ccd(10)),
        Outcome::Paid { .. }
    ));
    assert_eq!(
        refused(&w.pay(SELLER_AGENT, MALLORY, ccd(10))),
        RefusalReason::PayToNotAgentWallet
    );
}

// ---------- real testnet answers, through the guard ----------

/// A captured testnet answer, and the wallet it names (if any).
fn vector(id: u64) -> (Option<AccountAddress>, Vec<u8>) {
    let line = VECTORS
        .lines()
        .find(|l| l.split_once(' ').map(|(i, _)| i) == Some(&id.to_string()))
        .expect("vector");
    let hex = line.split_once(' ').unwrap().1;
    let bytes: Vec<u8> = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect();
    let wallet = registry_view::parse_agent_of(&bytes)
        .unwrap()
        .and_then(|v| v.agent_wallet);
    (wallet, bytes)
}

#[test]
fn testnet_answers_through_the_guard() {
    let mut w = World::new();
    let (wallet0, _) = vector(0);
    let (wallet174, _) = vector(174);
    let (wallet0, wallet174) = (wallet0.unwrap(), wallet174.unwrap());
    assert_ne!(wallet0, wallet174, "two different testnet owners");
    for acc in [wallet0, wallet174] {
        w.chain.create_account(Account::new(acc, ccd(1)));
    }
    let cases: [(u64, AccountAddress, Option<RefusalReason>); 7] = [
        (0, wallet0, None),
        (174, wallet174, None),
        (174, wallet0, Some(RefusalReason::PayToNotAgentWallet)),
        (11, wallet0, Some(RefusalReason::PayeeRevoked)),
        (48, wallet0, Some(RefusalReason::PayeeRevoked)),
        (53, wallet0, Some(RefusalReason::PayeeHasNoWallet)),
        (999999, wallet0, Some(RefusalReason::PayeeNotRegistered)),
    ];
    for (id, pay_to, want) in cases {
        let (_, bytes) = vector(id);
        w.set_mode(Mode::Raw(bytes));
        let before = w.balance(pay_to);
        let o = w.pay(AgentTokenId(id), pay_to, ccd(1));
        match want {
            None => {
                assert!(matches!(o, Outcome::Paid { .. }), "agent {id}: {o:?}");
                assert_eq!(w.balance(pay_to), before + ccd(1));
            }
            Some(r) => {
                assert_eq!(refused(&o), r, "agent {id}");
                assert_eq!(w.balance(pay_to), before);
            }
        }
    }
    // Agent 0's answer, given when agent 1 was asked: not taken.
    let (_, bytes) = vector(0);
    w.set_mode(Mode::Raw(bytes));
    assert_eq!(
        refused(&w.pay(AgentTokenId(1), wallet0, ccd(1))),
        RefusalReason::RegistryWrongAgent
    );
}

// ---------- found by the self-review (19 Nov) ----------

#[test]
fn the_agent_cannot_be_owner_or_approver() {
    let mut w = World::new();
    let reg = w.registry;
    for (owner, agent, approver) in [(AGENT, AGENT, APPROVER), (OWNER, AGENT, AGENT)] {
        let err = w
            .try_new_guard(owner, agent, approver, reg, policy())
            .expect_err("refused");
        assert_eq!(init_code(&err), Some(code(Error::InvalidRoles)));
    }
    // The owner may also be the approver (a one-person setup).
    assert!(w.try_new_guard(OWNER, AGENT, OWNER, reg, policy()).is_ok());
}

#[test]
fn a_policy_that_makes_no_sense_is_refused() {
    let mut w = World::new();
    let reg = w.registry;
    let bad = [
        Policy {
            per_payment_max: Amount::zero(),
            ..policy()
        },
        Policy {
            daily_max: Amount::zero(),
            ..policy()
        },
        Policy {
            approval_above: ccd(101),
            ..policy()
        },
    ];
    for p in bad {
        let err = w
            .try_new_guard(OWNER, AGENT, APPROVER, reg, p)
            .expect_err("refused");
        assert_eq!(init_code(&err), Some(code(Error::InvalidPolicy)), "{p:?}");
        let g = w.guard;
        rejected_with(
            w.update(OWNER, g, "setPolicy", &p, Amount::zero()),
            Error::InvalidPolicy,
        );
    }
    // approval_above equal to per_payment_max is allowed: nothing waits.
    assert!(
        w.try_new_guard(
            OWNER,
            AGENT,
            APPROVER,
            reg,
            Policy {
                approval_above: ccd(100),
                ..policy()
            }
        )
        .is_ok()
    );
}

#[test]
fn the_agent_cannot_pay_itself_through_a_registered_agent() {
    let mut w = World::new();
    // The agent registers itself, with its own account as the wallet.
    let own = w.register(AGENT, Some(AGENT));
    assert_eq!(
        refused(&w.pay(own, AGENT, ccd(10))),
        RefusalReason::PayToIsAgent
    );
    assert_eq!(
        refused(&w.pay(own, AGENT, ccd(60))),
        RefusalReason::PayToIsAgent
    );
    assert_eq!(w.guard_balance(), ccd(1_000));
}

#[test]
fn withdraw_is_the_owners() {
    let mut w = World::new();
    let g = w.guard;
    let to = WithdrawParams {
        to: OWNER,
        amount: ccd(400),
    };
    for who in [AGENT, APPROVER, MALLORY] {
        rejected_with(
            w.update(who, g, "withdraw", &to, Amount::zero()),
            Error::NotOwner,
        );
    }
    rejected_with(
        w.update(
            OWNER,
            g,
            "withdraw",
            &WithdrawParams {
                amount: ccd(1_001),
                ..to.clone()
            },
            Amount::zero(),
        ),
        Error::CannotAfford,
    );
    rejected_with(
        w.update(
            OWNER,
            g,
            "withdraw",
            &WithdrawParams {
                amount: Amount::zero(),
                ..to.clone()
            },
            Amount::zero(),
        ),
        Error::ZeroAmount,
    );
    let ok = w.update(OWNER, g, "withdraw", &to, Amount::zero()).unwrap();
    assert_eq!(
        events(&ok),
        [GuardEvent::Withdrawn {
            to: OWNER,
            amount: ccd(400)
        }]
    );
    assert_eq!(w.guard_balance(), ccd(600));
}

#[test]
fn a_lowered_cap_refuses_a_held_payment_at_approval() {
    let mut w = World::new();
    let g = w.guard;
    let payload = w.hold(SELLER_AGENT, SELLER, ccd(80));
    let lower = Policy {
        per_payment_max: ccd(70),
        ..policy()
    };
    rejected_with(
        w.update(APPROVER, g, "setPolicy", &lower, Amount::zero()),
        Error::NotOwner,
    );
    let ok = w
        .update(OWNER, g, "setPolicy", &lower, Amount::zero())
        .unwrap();
    assert_eq!(events(&ok), [GuardEvent::PolicySet { policy: lower }]);
    assert_eq!(
        refused(&w.approve_as(APPROVER, &payload).unwrap().0),
        RefusalReason::AbovePerPaymentMax
    );
    assert_eq!(w.pending(payload.request_id), None);
    assert_eq!(w.guard_balance(), ccd(1_000));
}

#[test]
fn the_payload_hash_is_sha256_of_domain_guard_and_payload() {
    use sha2::Digest;
    let mut w = World::new();
    let o = w.pay(SELLER_AGENT, SELLER, ccd(60));
    let Outcome::Held { payload_hash, .. } = o else {
        panic!("{o:?}")
    };
    let payload = held(&w, &o);
    let mut bytes = PAYLOAD_DOMAIN.to_vec();
    bytes.extend(to_bytes(&w.guard));
    bytes.extend(to_bytes(&payload));
    let want: [u8; 32] = sha2::Sha256::digest(&bytes).into();
    assert_eq!(payload_hash, want);
    // Another guard, same payload: another hash.
    let other = w.new_guard(w.registry);
    let mut bytes = PAYLOAD_DOMAIN.to_vec();
    bytes.extend(to_bytes(&other));
    bytes.extend(to_bytes(&payload));
    assert_ne!(payload_hash, <[u8; 32]>::from(sha2::Sha256::digest(&bytes)));
}

#[test]
fn a_wallet_with_no_account_behind_it() {
    let mut w = World::new();
    let ghost = AccountAddress([0xee; 32]);
    let agent = w.register(SELLER, Some(ghost));
    let (o, ev) = w.pay_as(AGENT, &w.params(agent, ghost, ccd(10))).unwrap();
    assert_eq!(refused(&o), RefusalReason::TransferFailed);
    assert!(matches!(
        ev[..],
        [GuardEvent::Refused {
            reason: RefusalReason::TransferFailed,
            ..
        }]
    ));
    assert_eq!(w.guard_balance(), ccd(1_000));
    assert_eq!(w.config().window_spent, Amount::zero(), "nothing counted");
    // Held, then approved: the approval rejects and the entry waits.
    let payload = w.hold(agent, ghost, ccd(60));
    rejected_with(w.approve_as(APPROVER, &payload), Error::TransferFailed);
    assert!(w.pending(payload.request_id).is_some());
}

#[test]
fn expiry_may_be_exactly_seven_days_ahead() {
    let mut w = World::new();
    let p = PayParams {
        expires_at: Timestamp::from_timestamp_millis(w.now().timestamp_millis() + 7 * 24 * HOUR),
        ..w.params(SELLER_AGENT, SELLER, ccd(10))
    };
    assert!(matches!(
        w.pay_as(AGENT, &p).unwrap().0,
        Outcome::Paid { .. }
    ));
    // And one millisecond ahead is enough.
    let p = PayParams {
        expires_at: Timestamp::from_timestamp_millis(w.now().timestamp_millis() + 1),
        ..p
    };
    assert!(matches!(
        w.pay_as(AGENT, &p).unwrap().0,
        Outcome::Paid { .. }
    ));
}

#[test]
fn a_payment_costs_little_energy() {
    // The registry call is inside these figures. Printed with --nocapture.
    let mut w = World::new();
    let g = w.guard;
    let paid = w
        .update(
            AGENT,
            g,
            "pay",
            &w.params(SELLER_AGENT, SELLER, ccd(10)),
            Amount::zero(),
        )
        .unwrap();
    let held_call = w
        .update(
            AGENT,
            g,
            "pay",
            &w.params(SELLER_AGENT, SELLER, ccd(60)),
            Amount::zero(),
        )
        .unwrap();
    let payload = held(&w, &held_call.parse_return_value().unwrap());
    let approved = w
        .update(APPROVER, g, "approve", &payload, Amount::zero())
        .unwrap();
    let refused_call = w
        .update(
            AGENT,
            g,
            "pay",
            &w.params(AgentTokenId(99), SELLER, ccd(10)),
            Amount::zero(),
        )
        .unwrap();
    for (what, r) in [
        ("pay, paid", &paid),
        ("pay, held", &held_call),
        ("approve, paid", &approved),
        ("pay, refused", &refused_call),
    ] {
        println!(
            "{what}: {} NRG, fee {}",
            r.energy_used.energy, r.transaction_fee
        );
        assert!(
            r.energy_used.energy < 20_000,
            "{what}: {}",
            r.energy_used.energy
        );
    }
}
