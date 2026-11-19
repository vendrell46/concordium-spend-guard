//! A test-only CIS-8004 Agent Registry, written from the spec and from what
//! the testnet registry `<12802,0>` answers (its source isn't public). It
//! keeps only what the guard reads and what changes it: `register`,
//! `setAgentWallet`, `transfer`, `revoke` and `agentOf`.
//!
//! Simplifications, all on the write side, so none reaches the guard:
//! - `setAgentWallet` takes the new wallet with no signed proof.
//! - `transfer` moves one agent to an account, with no CIS-2 operators.
//! - No metadata writes or external-reference checks; `register` may store a
//!   reference as given.
//!
//! `setMode` (admin only) switches `agentOf` between the deployed behaviour
//! (`None` for an unknown agent) and the spec's (reject with -7200), or makes
//! it misbehave, so the guard's fail-closed paths can be tested.
//!
//! Never deploy this outside a test chain.
#![no_std]

use concordium_std::*;
use registry_view::{AgentStatus, AgentTokenId, AgentView, ExternalReference};

pub const AGENT_NOT_FOUND: i32 = -7200;
pub const UNAUTHORIZED: i32 = -7201;
pub const AGENT_REVOKED: i32 = -7202;
pub const INVALID_TRANSFER: i32 = -7213;
pub const PARSE: i32 = -1;
pub const BROKEN_ON_PURPOSE: i32 = -9000;

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Parse,
    AgentNotFound,
    Unauthorized,
    AgentRevoked,
    InvalidTransfer,
    BrokenOnPurpose,
}

impl From<ParseError> for Error {
    fn from(_: ParseError) -> Self {
        Error::Parse
    }
}

impl From<Error> for Reject {
    fn from(e: Error) -> Self {
        let code = match e {
            Error::Parse => PARSE,
            Error::AgentNotFound => AGENT_NOT_FOUND,
            Error::Unauthorized => UNAUTHORIZED,
            Error::AgentRevoked => AGENT_REVOKED,
            Error::InvalidTransfer => INVALID_TRANSFER,
            Error::BrokenOnPurpose => BROKEN_ON_PURPOSE,
        };
        Reject::new(code).unwrap_or_default()
    }
}

/// How `agentOf` answers.
#[derive(Clone, Debug, PartialEq, Eq, Serial, Deserial, SchemaType)]
pub enum Mode {
    /// As testnet: `Option<AgentView>`, `None` when unknown.
    Deployed,
    /// As the CIS-8004 text: `AgentView`, reject -7200 when unknown. (Bare
    /// `AgentView`, without the `Option` tag.)
    Spec,
    /// Rejects every call with -9000.
    Reject,
    /// Returns these bytes, whatever was asked.
    Raw(Vec<u8>),
    /// Answers with the record of the agent one id higher than asked (or
    /// `None`), to test that the guard checks the id in the answer.
    OffByOne,
    /// Traps.
    Trap,
}

#[derive(Clone, Debug, PartialEq, Eq, Serial, Deserial)]
struct Agent {
    owner: AccountAddress,
    agent_uri: Option<String>,
    external_reference: Option<ExternalReference>,
    agent_wallet: Option<AccountAddress>,
    status: AgentStatus,
    registered_at: Timestamp,
    revoked_at: Option<Timestamp>,
    revocation_reason: Option<String>,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S = StateApi> {
    admin: AccountAddress,
    mode: Mode,
    next_id: u64,
    agents: StateMap<u64, Agent, S>,
}

#[init(contract = "cis8004_mock")]
fn init(ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    Ok(State {
        admin: ctx.init_origin(),
        mode: Mode::Deployed,
        next_id: 0,
        agents: state_builder.new_map(),
    })
}

fn sender_account(ctx: &ReceiveContext) -> Result<AccountAddress, Error> {
    match ctx.sender() {
        Address::Account(a) => Ok(a),
        Address::Contract(_) => Err(Error::Unauthorized),
    }
}

#[derive(Serial, Deserial, SchemaType)]
pub struct RegisterParam {
    pub agent_uri: Option<String>,
    pub external_reference: Option<ExternalReference>,
    /// The mock sets the wallet at registration; testnet agents mostly show
    /// the owner as their wallet.
    pub agent_wallet: Option<AccountAddress>,
}

/// Mints the next agent to the sending account and returns its id.
#[receive(
    contract = "cis8004_mock",
    name = "register",
    parameter = "RegisterParam",
    return_value = "AgentTokenId",
    mutable
)]
fn register(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<AgentTokenId, Error> {
    let owner = sender_account(ctx)?;
    let p: RegisterParam = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let state = host.state_mut();
    let id = state.next_id;
    state.next_id += 1;
    let _ = state.agents.insert(
        id,
        Agent {
            owner,
            agent_uri: p.agent_uri,
            external_reference: p.external_reference,
            agent_wallet: p.agent_wallet,
            status: AgentStatus::Active,
            registered_at: now,
            revoked_at: None,
            revocation_reason: None,
        },
    );
    Ok(AgentTokenId(id))
}

fn owned_active<'a>(
    ctx: &ReceiveContext,
    state: &'a mut State,
    id: AgentTokenId,
) -> Result<StateRefMut<'a, Agent, StateApi>, Error> {
    let sender = sender_account(ctx)?;
    let agent = state.agents.get_mut(&id.0).ok_or(Error::AgentNotFound)?;
    if agent.owner != sender {
        return Err(Error::Unauthorized);
    }
    if agent.status != AgentStatus::Active {
        return Err(Error::AgentRevoked);
    }
    Ok(agent)
}

#[derive(Serial, Deserial, SchemaType)]
pub struct SetAgentWalletParam {
    pub token_id: AgentTokenId,
    pub new_wallet: AccountAddress,
}

#[receive(
    contract = "cis8004_mock",
    name = "setAgentWallet",
    parameter = "SetAgentWalletParam",
    mutable
)]
fn set_agent_wallet(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), Error> {
    let p: SetAgentWalletParam = ctx.parameter_cursor().get()?;
    owned_active(ctx, host.state_mut(), p.token_id)?.agent_wallet = Some(p.new_wallet);
    Ok(())
}

#[derive(Serial, Deserial, SchemaType)]
pub struct TransferParam {
    pub token_id: AgentTokenId,
    pub to: AccountAddress,
}

/// CIS-8004 transfer semantics: clears the external reference and the wallet.
#[receive(
    contract = "cis8004_mock",
    name = "transfer",
    parameter = "TransferParam",
    mutable
)]
fn transfer(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), Error> {
    let p: TransferParam = ctx.parameter_cursor().get()?;
    let mut agent = owned_active(ctx, host.state_mut(), p.token_id)?;
    agent.owner = p.to;
    agent.external_reference = None;
    agent.agent_wallet = None;
    Ok(())
}

#[derive(Serial, Deserial, SchemaType)]
pub struct RevokeParam {
    pub token_id: AgentTokenId,
    pub reason: Option<String>,
}

/// CIS-8004 revoke: status Revoked, reference cleared, **wallet kept**.
#[receive(
    contract = "cis8004_mock",
    name = "revoke",
    parameter = "RevokeParam",
    mutable
)]
fn revoke(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), Error> {
    let p: RevokeParam = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let mut agent = owned_active(ctx, host.state_mut(), p.token_id)?;
    agent.status = AgentStatus::Revoked;
    agent.external_reference = None;
    agent.revoked_at = Some(now);
    agent.revocation_reason = p.reason;
    Ok(())
}

#[receive(
    contract = "cis8004_mock",
    name = "setMode",
    parameter = "Mode",
    mutable
)]
fn set_mode(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), Error> {
    if sender_account(ctx)? != host.state().admin {
        return Err(Error::Unauthorized);
    }
    host.state_mut().mode = ctx.parameter_cursor().get()?;
    Ok(())
}

fn view_of(state: &State, id: u64) -> Option<AgentView> {
    state.agents.get(&id).map(|a| AgentView {
        token_id: AgentTokenId(id),
        owner_account: a.owner,
        agent_uri: a.agent_uri.clone(),
        metadata_hash: None,
        external_reference: a.external_reference.clone(),
        agent_wallet: a.agent_wallet,
        status: a.status,
        registered_at: a.registered_at,
        revoked_at: a.revoked_at,
        revocation_reason: a.revocation_reason.clone(),
        on_chain_metadata: Vec::new(),
    })
}

/// Written with a raw return value, since the answer's type depends on the
/// mode.
#[receive(
    contract = "cis8004_mock",
    name = "agentOf",
    parameter = "AgentTokenId"
)]
fn agent_of(ctx: &ReceiveContext, host: &Host<State>) -> Result<RawReturnValue, Error> {
    let id: AgentTokenId = ctx.parameter_cursor().get()?;
    let state = host.state();
    let bytes = match &state.mode {
        Mode::Deployed => to_bytes(&view_of(state, id.0)),
        Mode::Spec => to_bytes(&view_of(state, id.0).ok_or(Error::AgentNotFound)?),
        Mode::Reject => return Err(Error::BrokenOnPurpose),
        Mode::Raw(b) => b.clone(),
        Mode::OffByOne => to_bytes(&view_of(state, id.0.wrapping_add(1))),
        Mode::Trap => trap(),
    };
    Ok(RawReturnValue(bytes))
}

/// Return bytes as they are, with no length prefix.
pub struct RawReturnValue(pub Vec<u8>);

impl Serial for RawReturnValue {
    fn serial<W: Write>(&self, out: &mut W) -> Result<(), W::Err> {
        out.write_all(&self.0)
    }
}
