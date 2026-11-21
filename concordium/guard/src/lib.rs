//! concordium-spend-guard: a contract that holds an AI agent's CCD and pays
//! only under the owner's policy.
//!
//! - **Caps.** A payment above `per_payment_max` is refused. One above
//!   `approval_above`, or one that would take the agent's own spending in the
//!   rolling window past `daily_max`, waits for the human approver.
//! - **Registered payees only.** Every payment names the payee's CIS-8004
//!   agent. The guard asks the registry the policy trusts (`agentOf`) and pays
//!   only an `Active` agent, and only to the `agent_wallet` the registry
//!   holds. It asks again when a held payment is approved, so a revocation or
//!   a wallet change while the payment waits is seen.
//! - **Approval bound to the payload.** The approver sends the full payment
//!   back; it must equal the stored one field by field.
//! - **A record of everything.** Every request gets an id and one event:
//!   refused, held or paid. A held one later gets one more: paid, refused,
//!   expired, rejected or cancelled. `init` logs the configuration it
//!   starts from, and every change the owner makes is an event too, so the
//!   record can be rebuilt from the events alone.
//! - **Roles can change; limits don't reset.** A new agent key cancels what
//!   the old key had waiting, but starts from what was already spent in the
//!   window. A new registry cancels what was waiting, because agent ids
//!   belong to the registry that issued them. A new approver decides on what
//!   is already waiting.
//! - **Nothing expired blocks the queue.** Anyone can prune held requests
//!   past their expiry, and a full queue prunes itself before refusing.
//!
//! Refusals return `Ok` with an event, so they stay on chain. Calls that are
//! wrong in themselves (wrong sender, malformed input) reject, and nothing is
//! recorded.
#![no_std]

use concordium_std::*;
use registry_view::{AgentTokenId, PayeeCheck, check_payee, parse_agent_of};

/// Domain separator for `payload_hash`.
pub const PAYLOAD_DOMAIN: &[u8] = b"concordium-spend-guard/payload/v1";
/// The rolling window is `WINDOW_SLOTS` slots of `SLOT_MS`: one hour each, so
/// the window covers between 23 and 24 hours.
pub const SLOT_MS: u64 = 3_600_000;
pub const WINDOW_SLOTS: u64 = 24;
/// Held payments at once.
pub const MAX_PENDING: u32 = 32;
/// The furthest ahead a request may expire.
pub const MAX_EXPIRY_MS: u64 = 7 * 24 * 3_600_000;
/// CIS-8004's `AgentNotFound`. The testnet registry answers `None` instead;
/// both mean "not registered".
pub const REGISTRY_AGENT_NOT_FOUND: i32 = -7200;
const AGENT_OF: EntrypointName = EntrypointName::new_unchecked("agentOf");

#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Policy {
    pub per_payment_max: Amount,
    pub daily_max: Amount,
    pub approval_above: Amount,
}

impl Policy {
    fn is_valid(&self) -> bool {
        self.per_payment_max > Amount::zero()
            && self.approval_above <= self.per_payment_max
            && self.daily_max > Amount::zero()
    }
}

#[derive(Serial, Deserial, SchemaType)]
pub struct InitParams {
    pub agent: AccountAddress,
    pub approver: AccountAddress,
    pub registry: ContractAddress,
    pub policy: Policy,
}

/// What the agent asks for.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct PayParams {
    /// The payee's agent in the registry.
    pub payee_agent: AgentTokenId,
    /// Must be that agent's `agent_wallet`.
    pub pay_to: AccountAddress,
    pub amount: Amount,
    /// Opaque to the guard: for x402, the hash of the challenge being
    /// answered. Logged and bound into the payload.
    pub reference: [u8; 32],
    pub expires_at: Timestamp,
}

/// A request as stored and as the approver signs it.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct PaymentPayload {
    pub request_id: u64,
    pub payee_agent: AgentTokenId,
    pub pay_to: AccountAddress,
    pub amount: Amount,
    pub reference: [u8; 32],
    pub expires_at: Timestamp,
}

#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefusalReason {
    Paused,
    AbovePerPaymentMax,
    /// The agent's own account as the payee, at any of its aliases: CCD
    /// would leave the guard's caps.
    PayToIsAgent,
    PayeeNotRegistered,
    PayeeRevoked,
    PayeeHasNoWallet,
    PayToNotAgentWallet,
    /// The registry answered for a different agent than the one asked.
    RegistryWrongAgent,
    /// The call to the registry failed (missing, rejected, trapped).
    RegistryUnavailable,
    /// The registry's answer didn't parse as an `agentOf` answer.
    RegistryUnreadable,
    TooManyPending,
    InsufficientBalance,
    TransferFailed,
}

#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub enum HoldReason {
    AboveThreshold,
    DailyCap,
}

/// Why a held request was dropped without anyone deciding on it.
#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub enum CancelReason {
    /// The owner set a new agent: the old key's requests don't outlive it.
    AgentChanged,
    /// The owner set a new registry: the request's agent id named an agent
    /// in the old one.
    RegistryChanged,
}

#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub enum PayMode {
    Autonomous,
    Approved,
}

/// Returned by `pay` and `approve`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Refused {
        request_id: u64,
        reason: RefusalReason,
    },
    Held {
        request_id: u64,
        reason: HoldReason,
        payload_hash: [u8; 32],
    },
    Paid {
        request_id: u64,
        to: AccountAddress,
        amount: Amount,
    },
    Expired {
        request_id: u64,
    },
}

#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub enum GuardEvent {
    Refused {
        request_id: u64,
        payee_agent: AgentTokenId,
        pay_to: AccountAddress,
        amount: Amount,
        reason: RefusalReason,
    },
    Held {
        request_id: u64,
        payee_agent: AgentTokenId,
        pay_to: AccountAddress,
        amount: Amount,
        reason: HoldReason,
        payload_hash: [u8; 32],
    },
    Paid {
        request_id: u64,
        payee_agent: AgentTokenId,
        pay_to: AccountAddress,
        amount: Amount,
        reference: [u8; 32],
        mode: PayMode,
    },
    Expired {
        request_id: u64,
    },
    Rejected {
        request_id: u64,
        by: AccountAddress,
    },
    Deposited {
        from: Address,
        amount: Amount,
    },
    Withdrawn {
        to: AccountAddress,
        amount: Amount,
    },
    PolicySet {
        policy: Policy,
    },
    PausedSet {
        paused: bool,
    },
    AgentSet {
        agent: AccountAddress,
    },
    ApproverSet {
        approver: AccountAddress,
    },
    RegistrySet {
        registry: ContractAddress,
    },
    Cancelled {
        request_id: u64,
        reason: CancelReason,
    },
    /// Logged once, by `init`: the configuration the record starts from.
    Initialized {
        owner: AccountAddress,
        agent: AccountAddress,
        approver: AccountAddress,
        registry: ContractAddress,
        policy: Policy,
    },
}

/// Rejections. Nothing is recorded when a call rejects.
#[derive(Debug, PartialEq, Eq, Reject, Serial, SchemaType)]
pub enum Error {
    #[from(ParseError)]
    ParseParams,
    #[from(LogError)]
    LogFailed,
    NotAgent,
    NotApprover,
    NotOwner,
    NotOwnerOrApprover,
    ZeroAmount,
    AlreadyExpired,
    ExpiryTooFar,
    InvalidPolicy,
    /// The agent can't also be the owner or the approver.
    InvalidRoles,
    NoSuchRequest,
    PayloadMismatch,
    Paused,
    CannotAfford,
    /// At approval: the registry didn't answer. The request keeps waiting.
    RegistryUnavailable,
    TransferFailed,
    Overflow,
}

#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Slot {
    pub index: u64,
    pub autonomous: Amount,
    pub approved: Amount,
}

#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Pending {
    pub payload: PaymentPayload,
    pub reason: HoldReason,
    pub held_at: Timestamp,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S = StateApi> {
    owner: AccountAddress,
    agent: AccountAddress,
    approver: AccountAddress,
    registry: ContractAddress,
    policy: Policy,
    paused: bool,
    next_request_id: u64,
    pending_count: u32,
    /// At most `WINDOW_SLOTS` entries; older ones are dropped on write.
    slots: Vec<Slot>,
    pending: StateMap<u64, Pending, S>,
}

impl State {
    fn window_autonomous(&self, current: u64) -> Option<Amount> {
        self.slots
            .iter()
            .filter(|s| in_window(s.index, current))
            .try_fold(Amount::zero(), |acc, s| acc.checked_add(s.autonomous))
    }

    fn record_spend(&mut self, current: u64, amount: Amount, mode: PayMode) -> Result<(), Error> {
        self.slots.retain(|s| in_window(s.index, current));
        let slot = match self.slots.iter_mut().find(|s| s.index == current) {
            Some(slot) => slot,
            None => {
                self.slots.push(Slot {
                    index: current,
                    autonomous: Amount::zero(),
                    approved: Amount::zero(),
                });
                self.slots.last_mut().ok_or(Error::Overflow)?
            }
        };
        let field = match mode {
            PayMode::Autonomous => &mut slot.autonomous,
            PayMode::Approved => &mut slot.approved,
        };
        *field = field.checked_add(amount).ok_or(Error::Overflow)?;
        Ok(())
    }
}

fn in_window(index: u64, current: u64) -> bool {
    index <= current && current - index < WINDOW_SLOTS
}

fn slot_of(now: Timestamp) -> u64 {
    now.timestamp_millis() / SLOT_MS
}

#[init(
    contract = "ccd_spend_guard",
    parameter = "InitParams",
    error = "Error",
    event = "GuardEvent",
    enable_logger
)]
fn init(
    ctx: &InitContext,
    state_builder: &mut StateBuilder,
    logger: &mut Logger,
) -> Result<State, Error> {
    let p: InitParams = ctx.parameter_cursor().get()?;
    if !p.policy.is_valid() {
        return Err(Error::InvalidPolicy);
    }
    // Aliases too: every Concordium account has 2^24 addresses that differ
    // only in their last 3 bytes, and any of them sends as the account.
    if p.agent.is_alias(&ctx.init_origin()) || p.agent.is_alias(&p.approver) {
        return Err(Error::InvalidRoles);
    }
    let initialized = GuardEvent::Initialized {
        owner: ctx.init_origin(),
        agent: p.agent,
        approver: p.approver,
        registry: p.registry,
        policy: p.policy,
    };
    logger.log(&initialized)?;
    Ok(State {
        owner: ctx.init_origin(),
        agent: p.agent,
        approver: p.approver,
        registry: p.registry,
        policy: p.policy,
        paused: false,
        next_request_id: 0,
        pending_count: 0,
        slots: Vec::new(),
        pending: state_builder.new_map(),
    })
}

/// Anyone may fund the guard.
#[receive(
    contract = "ccd_spend_guard",
    name = "deposit",
    error = "Error",
    payable,
    enable_logger
)]
fn deposit(
    ctx: &ReceiveContext,
    _host: &Host<State>,
    amount: Amount,
    logger: &mut Logger,
) -> Result<(), Error> {
    logger.log(&GuardEvent::Deposited {
        from: ctx.sender(),
        amount,
    })?;
    Ok(())
}

/// The registry's verdict on one payee, or why there isn't one.
fn ask_registry(
    host: &Host<State>,
    agent: AgentTokenId,
    pay_to: &AccountAddress,
) -> Result<PayeeCheck, RefusalReason> {
    let registry = host.state().registry;
    match host.invoke_contract_read_only(&registry, &agent, AGENT_OF, Amount::zero()) {
        Ok(Some(mut answer)) => {
            let mut bytes = vec![0u8; answer.size() as usize];
            answer
                .read_exact(&mut bytes)
                .map_err(|_| RefusalReason::RegistryUnreadable)?;
            let view = parse_agent_of(&bytes).map_err(|_| RefusalReason::RegistryUnreadable)?;
            Ok(check_payee(view.as_ref(), agent, pay_to))
        }
        // A V0 contract: no answer to read.
        Ok(None) => Err(RefusalReason::RegistryUnreadable),
        Err(CallContractError::LogicReject { reason, .. })
            if reason == REGISTRY_AGENT_NOT_FOUND =>
        {
            Ok(PayeeCheck::NotRegistered)
        }
        Err(_) => Err(RefusalReason::RegistryUnavailable),
    }
}

/// The owner's rules that need no registry, checked at request and again at
/// approval.
fn policy_refusal(state: &State, payload: &PaymentPayload) -> Option<RefusalReason> {
    if payload.amount > state.policy.per_payment_max {
        Some(RefusalReason::AbovePerPaymentMax)
    } else if payload.pay_to.is_alias(&state.agent) {
        Some(RefusalReason::PayToIsAgent)
    } else {
        None
    }
}

fn refusal_of(check: PayeeCheck) -> Option<RefusalReason> {
    match check {
        PayeeCheck::Pays => None,
        PayeeCheck::NotRegistered => Some(RefusalReason::PayeeNotRegistered),
        PayeeCheck::Revoked => Some(RefusalReason::PayeeRevoked),
        PayeeCheck::NoWallet => Some(RefusalReason::PayeeHasNoWallet),
        PayeeCheck::NotAgentWallet => Some(RefusalReason::PayToNotAgentWallet),
        PayeeCheck::WrongAgent => Some(RefusalReason::RegistryWrongAgent),
    }
}

/// `sha256(PAYLOAD_DOMAIN ‖ guard address ‖ payload)`, all in Concordium's
/// serialization. What the approver's tool shows and compares.
pub fn hash_payload(
    crypto: &impl HasCryptoPrimitives,
    guard: &ContractAddress,
    payload: &PaymentPayload,
) -> [u8; 32] {
    let mut bytes = Vec::from(PAYLOAD_DOMAIN);
    bytes.extend_from_slice(&to_bytes(guard));
    bytes.extend_from_slice(&to_bytes(payload));
    crypto.hash_sha2_256(&bytes).0
}

fn refuse(
    logger: &mut Logger,
    payload: &PaymentPayload,
    reason: RefusalReason,
) -> Result<Outcome, Error> {
    logger.log(&GuardEvent::Refused {
        request_id: payload.request_id,
        payee_agent: payload.payee_agent,
        pay_to: payload.pay_to,
        amount: payload.amount,
        reason,
    })?;
    Ok(Outcome::Refused {
        request_id: payload.request_id,
        reason,
    })
}

/// Sends the CCD and records it. The balance was checked by the caller, so a
/// failed transfer means the account doesn't exist.
fn send(
    host: &mut Host<State>,
    logger: &mut Logger,
    payload: &PaymentPayload,
    mode: PayMode,
    current: u64,
) -> Result<Outcome, Error> {
    host.invoke_transfer(&payload.pay_to, payload.amount)
        .map_err(|_| Error::TransferFailed)?;
    host.state_mut()
        .record_spend(current, payload.amount, mode)?;
    logger.log(&GuardEvent::Paid {
        request_id: payload.request_id,
        payee_agent: payload.payee_agent,
        pay_to: payload.pay_to,
        amount: payload.amount,
        reference: payload.reference,
        mode,
    })?;
    Ok(Outcome::Paid {
        request_id: payload.request_id,
        to: payload.pay_to,
        amount: payload.amount,
    })
}

/// The agent's only entrypoint.
#[receive(
    contract = "ccd_spend_guard",
    name = "pay",
    parameter = "PayParams",
    return_value = "Outcome",
    error = "Error",
    mutable,
    enable_logger,
    crypto_primitives
)]
fn pay(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut Logger,
    crypto: &CryptoPrimitives,
) -> Result<Outcome, Error> {
    // 1. Wrong caller or malformed input: reject, nothing recorded.
    if ctx.sender() != Address::Account(host.state().agent) {
        return Err(Error::NotAgent);
    }
    let p: PayParams = ctx.parameter_cursor().get()?;
    if p.amount == Amount::zero() {
        return Err(Error::ZeroAmount);
    }
    let now = ctx.metadata().slot_time();
    if p.expires_at <= now {
        return Err(Error::AlreadyExpired);
    }
    if p.expires_at.timestamp_millis() - now.timestamp_millis() > MAX_EXPIRY_MS {
        return Err(Error::ExpiryTooFar);
    }

    // 2. Every request that gets this far has an id and an event.
    let state = host.state_mut();
    let request_id = state.next_request_id;
    state.next_request_id = request_id.checked_add(1).ok_or(Error::Overflow)?;
    let payload = PaymentPayload {
        request_id,
        payee_agent: p.payee_agent,
        pay_to: p.pay_to,
        amount: p.amount,
        reference: p.reference,
        expires_at: p.expires_at,
    };
    let policy = state.policy;
    if state.paused {
        return refuse(logger, &payload, RefusalReason::Paused);
    }
    if let Some(reason) = policy_refusal(state, &payload) {
        return refuse(logger, &payload, reason);
    }

    // 3. The payee, from the registry, before anything is held or paid.
    match ask_registry(host, payload.payee_agent, &payload.pay_to) {
        Ok(check) => {
            if let Some(reason) = refusal_of(check) {
                return refuse(logger, &payload, reason);
            }
        }
        Err(reason) => return refuse(logger, &payload, reason),
    }

    // 4. Above the threshold or over the window: wait for the human.
    let current = slot_of(now);
    let spent = host.state().window_autonomous(current);
    let over_window = spent
        .and_then(|s| s.checked_add(payload.amount))
        .is_none_or(|total| total > policy.daily_max);
    let hold = if payload.amount > policy.approval_above {
        Some(HoldReason::AboveThreshold)
    } else if over_window {
        Some(HoldReason::DailyCap)
    } else {
        None
    };
    if let Some(reason) = hold {
        // A full queue first drops what has expired: it can never be paid.
        if host.state().pending_count >= MAX_PENDING {
            sweep_expired(host, logger, now)?;
        }
        let state = host.state_mut();
        if state.pending_count >= MAX_PENDING {
            return refuse(logger, &payload, RefusalReason::TooManyPending);
        }
        let payload_hash = hash_payload(crypto, &ctx.self_address(), &payload);
        state.pending_count += 1;
        // Request ids are never reused, so nothing is replaced.
        let _ = state.pending.insert(
            request_id,
            Pending {
                payload: payload.clone(),
                reason,
                held_at: now,
            },
        );
        logger.log(&GuardEvent::Held {
            request_id,
            payee_agent: payload.payee_agent,
            pay_to: payload.pay_to,
            amount: payload.amount,
            reason,
            payload_hash,
        })?;
        return Ok(Outcome::Held {
            request_id,
            reason,
            payload_hash,
        });
    }

    // 5. Pay now, if the guard can.
    if host.self_balance() < payload.amount {
        return refuse(logger, &payload, RefusalReason::InsufficientBalance);
    }
    match send(host, logger, &payload, PayMode::Autonomous, current) {
        Err(Error::TransferFailed) => refuse(logger, &payload, RefusalReason::TransferFailed),
        other => other,
    }
}

/// Pays exactly the payload the approver sends, if it is the stored one and
/// the registry still lets it go.
#[receive(
    contract = "ccd_spend_guard",
    name = "approve",
    parameter = "PaymentPayload",
    return_value = "Outcome",
    error = "Error",
    mutable,
    enable_logger
)]
fn approve(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut Logger,
) -> Result<Outcome, Error> {
    // 1. Caller, then the payload against the stored one. A mismatch keeps
    //    the entry, so it can still be rejected.
    let approver = host.state().approver;
    if ctx.sender() != Address::Account(approver) {
        return Err(Error::NotApprover);
    }
    let payload: PaymentPayload = ctx.parameter_cursor().get()?;
    let request_id = payload.request_id;
    let stored = host
        .state()
        .pending
        .get(&request_id)
        .map(|e| e.payload.clone())
        .ok_or(Error::NoSuchRequest)?;
    if stored != payload {
        return Err(Error::PayloadMismatch);
    }

    // 2. Too late: return, so the removal sticks.
    let now = ctx.metadata().slot_time();
    if now >= payload.expires_at {
        remove_pending(host, request_id);
        logger.log(&GuardEvent::Expired { request_id })?;
        return Ok(Outcome::Expired { request_id });
    }

    // 3. Paused: nothing leaves, and the entry waits.
    if host.state().paused {
        return Err(Error::Paused);
    }

    // 4. The policy and the registry may have changed since the request. A
    //    definite no removes the entry; a registry that doesn't answer leaves
    //    it waiting.
    let refusal = if let Some(reason) = policy_refusal(host.state(), &payload) {
        Some(reason)
    } else {
        match ask_registry(host, payload.payee_agent, &payload.pay_to) {
            Ok(check) => refusal_of(check),
            Err(_) => return Err(Error::RegistryUnavailable),
        }
    };
    if let Some(reason) = refusal {
        remove_pending(host, request_id);
        return refuse(logger, &payload, reason);
    }

    // 5. Can't pay yet: the entry waits for the owner to top up.
    if host.self_balance() < payload.amount {
        return Err(Error::CannotAfford);
    }

    // 6. Single use; counted as approved, not against `daily_max`.
    remove_pending(host, request_id);
    send(host, logger, &payload, PayMode::Approved, slot_of(now))
}

fn remove_pending(host: &mut Host<State>, request_id: u64) {
    let state = host.state_mut();
    if state.pending.remove_and_get(&request_id).is_some() {
        state.pending_count -= 1;
    }
}

/// Held request ids in numeric order (the map iterates in key-byte order),
/// or only those expired at `now`. At most `MAX_PENDING`.
fn held_ids(state: &State, expired_at: Option<Timestamp>) -> Vec<u64> {
    let mut ids: Vec<u64> = state
        .pending
        .iter()
        .filter(|(_, e)| expired_at.is_none_or(|now| now >= e.payload.expires_at))
        .map(|(id, _)| *id)
        .collect();
    ids.sort_unstable();
    ids
}

/// Removes every held request expired at `now`, with an `Expired` event
/// each, as `approve` would. Returns how many.
fn sweep_expired(
    host: &mut Host<State>,
    logger: &mut Logger,
    now: Timestamp,
) -> Result<u32, Error> {
    let ids = held_ids(host.state(), Some(now));
    for &request_id in &ids {
        remove_pending(host, request_id);
        logger.log(&GuardEvent::Expired { request_id })?;
    }
    Ok(ids.len() as u32)
}

/// Removes every held request, with a `Cancelled` event each.
fn cancel_all(
    host: &mut Host<State>,
    logger: &mut Logger,
    reason: CancelReason,
) -> Result<(), Error> {
    for request_id in held_ids(host.state(), None) {
        remove_pending(host, request_id);
        logger.log(&GuardEvent::Cancelled { request_id, reason })?;
    }
    Ok(())
}

/// Anyone. A request past its expiry can never be paid, so removing it moves
/// no money; it frees its place without waiting for the approver.
#[receive(
    contract = "ccd_spend_guard",
    name = "pruneExpired",
    return_value = "u32",
    error = "Error",
    mutable,
    enable_logger
)]
fn prune_expired(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut Logger,
) -> Result<u32, Error> {
    sweep_expired(host, logger, ctx.metadata().slot_time())
}

/// Drops a held request without paying.
#[receive(
    contract = "ccd_spend_guard",
    name = "reject",
    parameter = "u64",
    error = "Error",
    mutable,
    enable_logger
)]
fn reject(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> Result<(), Error> {
    let by = match ctx.sender() {
        Address::Account(a) if a == host.state().owner || a == host.state().approver => a,
        _ => return Err(Error::NotOwnerOrApprover),
    };
    let request_id: u64 = ctx.parameter_cursor().get()?;
    if host.state().pending.get(&request_id).is_none() {
        return Err(Error::NoSuchRequest);
    }
    remove_pending(host, request_id);
    logger.log(&GuardEvent::Rejected { request_id, by })?;
    Ok(())
}

/// Owner only. While paused nothing is paid: requests are refused and
/// approvals wait.
#[receive(
    contract = "ccd_spend_guard",
    name = "setPaused",
    parameter = "bool",
    error = "Error",
    mutable,
    enable_logger
)]
fn set_paused(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut Logger,
) -> Result<(), Error> {
    if ctx.sender() != Address::Account(host.state().owner) {
        return Err(Error::NotOwner);
    }
    let paused: bool = ctx.parameter_cursor().get()?;
    host.state_mut().paused = paused;
    logger.log(&GuardEvent::PausedSet { paused })?;
    Ok(())
}

#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct WithdrawParams {
    pub to: AccountAddress,
    pub amount: Amount,
}

/// Owner only. Held payments keep waiting; an approval the guard can no
/// longer afford waits for a top-up.
#[receive(
    contract = "ccd_spend_guard",
    name = "withdraw",
    parameter = "WithdrawParams",
    error = "Error",
    mutable,
    enable_logger
)]
fn withdraw(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut Logger,
) -> Result<(), Error> {
    if ctx.sender() != Address::Account(host.state().owner) {
        return Err(Error::NotOwner);
    }
    let p: WithdrawParams = ctx.parameter_cursor().get()?;
    if p.amount == Amount::zero() {
        return Err(Error::ZeroAmount);
    }
    if host.self_balance() < p.amount {
        return Err(Error::CannotAfford);
    }
    host.invoke_transfer(&p.to, p.amount)
        .map_err(|_| Error::TransferFailed)?;
    logger.log(&GuardEvent::Withdrawn {
        to: p.to,
        amount: p.amount,
    })?;
    Ok(())
}

/// Owner only. Takes effect for new requests and for approvals of held ones:
/// a held payment above a lowered `per_payment_max` is refused when
/// approved.
#[receive(
    contract = "ccd_spend_guard",
    name = "setPolicy",
    parameter = "Policy",
    error = "Error",
    mutable,
    enable_logger
)]
fn set_policy(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut Logger,
) -> Result<(), Error> {
    if ctx.sender() != Address::Account(host.state().owner) {
        return Err(Error::NotOwner);
    }
    let policy: Policy = ctx.parameter_cursor().get()?;
    if !policy.is_valid() {
        return Err(Error::InvalidPolicy);
    }
    host.state_mut().policy = policy;
    logger.log(&GuardEvent::PolicySet { policy })?;
    Ok(())
}

/// Owner only: a new key for the agent, when the old one is lost or leaked.
/// What the old key had waiting is cancelled, since it may not have been the
/// agent asking. The window's spending stays: a new key starts from what was
/// already paid. The same key again also cancels what is waiting.
#[receive(
    contract = "ccd_spend_guard",
    name = "setAgent",
    parameter = "AccountAddress",
    error = "Error",
    mutable,
    enable_logger
)]
fn set_agent(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut Logger,
) -> Result<(), Error> {
    if ctx.sender() != Address::Account(host.state().owner) {
        return Err(Error::NotOwner);
    }
    let agent: AccountAddress = ctx.parameter_cursor().get()?;
    if agent.is_alias(&host.state().owner) || agent.is_alias(&host.state().approver) {
        return Err(Error::InvalidRoles);
    }
    host.state_mut().agent = agent;
    logger.log(&GuardEvent::AgentSet { agent })?;
    cancel_all(host, logger, CancelReason::AgentChanged)
}

/// Owner only. What is waiting stays, for the new approver to decide: an
/// approval is a transaction from the approver's account, not a signature
/// kept somewhere, so nothing the old approver did can still execute.
#[receive(
    contract = "ccd_spend_guard",
    name = "setApprover",
    parameter = "AccountAddress",
    error = "Error",
    mutable,
    enable_logger
)]
fn set_approver(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut Logger,
) -> Result<(), Error> {
    if ctx.sender() != Address::Account(host.state().owner) {
        return Err(Error::NotOwner);
    }
    let approver: AccountAddress = ctx.parameter_cursor().get()?;
    if approver.is_alias(&host.state().agent) {
        return Err(Error::InvalidRoles);
    }
    host.state_mut().approver = approver;
    logger.log(&GuardEvent::ApproverSet { approver })?;
    Ok(())
}

/// Owner only. What is waiting is cancelled: its agent id named an agent in
/// the old registry, and the same id in another registry is another agent,
/// even if it lists the same wallet. Nothing checks that the address is a
/// registry; one that isn't refuses every payment (`RegistryUnavailable`).
#[receive(
    contract = "ccd_spend_guard",
    name = "setRegistry",
    parameter = "ContractAddress",
    error = "Error",
    mutable,
    enable_logger
)]
fn set_registry(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut Logger,
) -> Result<(), Error> {
    if ctx.sender() != Address::Account(host.state().owner) {
        return Err(Error::NotOwner);
    }
    let registry: ContractAddress = ctx.parameter_cursor().get()?;
    host.state_mut().registry = registry;
    logger.log(&GuardEvent::RegistrySet { registry })?;
    cancel_all(host, logger, CancelReason::RegistryChanged)
}

#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct ConfigView {
    pub owner: AccountAddress,
    pub agent: AccountAddress,
    pub approver: AccountAddress,
    pub registry: ContractAddress,
    pub policy: Policy,
    pub paused: bool,
    pub next_request_id: u64,
    pub pending_count: u32,
    /// The agent's own spending in the current window.
    pub window_spent: Amount,
}

#[receive(
    contract = "ccd_spend_guard",
    name = "view",
    return_value = "ConfigView",
    error = "Error"
)]
fn view(ctx: &ReceiveContext, host: &Host<State>) -> Result<ConfigView, Error> {
    let s = host.state();
    Ok(ConfigView {
        owner: s.owner,
        agent: s.agent,
        approver: s.approver,
        registry: s.registry,
        policy: s.policy,
        paused: s.paused,
        next_request_id: s.next_request_id,
        pending_count: s.pending_count,
        window_spent: s
            .window_autonomous(slot_of(ctx.metadata().slot_time()))
            .ok_or(Error::Overflow)?,
    })
}

#[receive(
    contract = "ccd_spend_guard",
    name = "viewPending",
    parameter = "u64",
    return_value = "Option<Pending>",
    error = "Error"
)]
fn view_pending(ctx: &ReceiveContext, host: &Host<State>) -> Result<Option<Pending>, Error> {
    let id: u64 = ctx.parameter_cursor().get()?;
    Ok(host.state().pending.get(&id).map(|e| e.clone()))
}

/// Every held request's id, in order: what the approver's tool lists.
#[receive(
    contract = "ccd_spend_guard",
    name = "pendingIds",
    return_value = "Vec<u64>",
    error = "Error"
)]
fn pending_ids(_ctx: &ReceiveContext, host: &Host<State>) -> Result<Vec<u64>, Error> {
    Ok(held_ids(host.state(), None))
}

/// The hash `pay` reports for a held payload, for the approver's tool.
#[receive(
    contract = "ccd_spend_guard",
    name = "payloadHash",
    parameter = "PaymentPayload",
    return_value = "[u8; 32]",
    error = "Error",
    crypto_primitives
)]
fn payload_hash(
    ctx: &ReceiveContext,
    _host: &Host<State>,
    crypto: &CryptoPrimitives,
) -> Result<[u8; 32], Error> {
    let payload: PaymentPayload = ctx.parameter_cursor().get()?;
    Ok(hash_payload(crypto, &ctx.self_address(), &payload))
}
