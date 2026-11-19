//! The CIS-8004 `agentOf` answer on the wire, as the testnet Agent Registry
//! `<12802,0>` returns it (read 19 Nov 2026, module `0e574737…d3eb`).
//!
//! Two departures from the CIS-8004 text, both seen on testnet and kept here:
//! - `agentOf` returns `Option<AgentView>`: an unknown token id answers `None`
//!   (one byte, `00`) instead of rejecting with `AgentNotFound` (-7200).
//! - `AgentView` ends with `on_chain_metadata`, a list of key and value pairs
//!   that the spec's `AgentView` grammar doesn't list.
//!
//! The registry's UI schema also has a second external reference kind,
//! `Cis10`, that the deployed module's schema doesn't. Both are read, since
//! they have the same shape; any other kind is a parse error, and the guard
//! refuses on a parse error.
//!
//! `vectors/agentof-testnet.json` holds the answers these types are checked
//! against, byte for byte.
#![no_std]

use concordium_std::*;

/// CIS-2 `TokenIdU64` wire form: a length byte that must be 8, then the id as
/// a little-endian u64. The testnet registry rejects any other length.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct AgentTokenId(pub u64);

impl Serial for AgentTokenId {
    fn serial<W: Write>(&self, out: &mut W) -> Result<(), W::Err> {
        8u8.serial(out)?;
        self.0.serial(out)
    }
}

impl Deserial for AgentTokenId {
    fn deserial<R: Read>(source: &mut R) -> ParseResult<Self> {
        if u8::deserial(source)? != 8 {
            return Err(ParseError::default());
        }
        Ok(AgentTokenId(u64::deserial(source)?))
    }
}

impl schema::SchemaType for AgentTokenId {
    fn get_type() -> schema::Type {
        schema::Type::ByteList(schema::SizeLength::U8)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serial, Deserial, SchemaType)]
pub enum AgentStatus {
    Active,
    Revoked,
}

/// A CIS-8 key binding (`Cis8`) or, in the UI's newer schema, a CIS-10
/// identifier (`Cis10`). Same three fields either way.
#[derive(Clone, Debug, PartialEq, Eq, Serial, Deserial, SchemaType)]
pub struct ExternalKey {
    pub namespace: String,
    pub key_type: String,
    pub key: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serial, Deserial, SchemaType)]
pub enum ExternalRefKind {
    Cis8(ExternalKey),
    Cis10(ExternalKey),
}

#[derive(Clone, Debug, PartialEq, Eq, Serial, Deserial, SchemaType)]
pub struct ExternalReference {
    pub contract_address: ContractAddress,
    pub kind: ExternalRefKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Serial, Deserial, SchemaType)]
pub struct MetadataEntry {
    pub key: String,
    pub value: Vec<u8>,
}

/// Field order is the wire order.
#[derive(Clone, Debug, PartialEq, Eq, Serial, Deserial, SchemaType)]
pub struct AgentView {
    pub token_id: AgentTokenId,
    pub owner_account: AccountAddress,
    pub agent_uri: Option<String>,
    pub metadata_hash: Option<[u8; 32]>,
    pub external_reference: Option<ExternalReference>,
    /// Cleared by a CIS-2 transfer; **left set by `revoke`**, so a payer must
    /// check `status` as well.
    pub agent_wallet: Option<AccountAddress>,
    pub status: AgentStatus,
    pub registered_at: Timestamp,
    pub revoked_at: Option<Timestamp>,
    pub revocation_reason: Option<String>,
    pub on_chain_metadata: Vec<MetadataEntry>,
}

/// Parses a whole `agentOf` answer, in either form:
/// - testnet's `Option<AgentView>`, which starts with `00` or `01`;
/// - the spec's bare `AgentView`, which starts with the token id's length
///   byte, always `08`. (The spec's "not found" is a reject, handled by the
///   caller.)
///
/// The first byte tells them apart, so no answer can be read both ways.
/// Trailing bytes are an error: they mean the registry's layout is not the
/// one these types describe.
pub fn parse_agent_of(bytes: &[u8]) -> ParseResult<Option<AgentView>> {
    let mut cursor = Cursor::new(bytes);
    let view = if bytes.first() == Some(&8) {
        Some(AgentView::deserial(&mut cursor)?)
    } else {
        Option::<AgentView>::deserial(&mut cursor)?
    };
    if cursor.offset != bytes.len() {
        return Err(ParseError::default());
    }
    Ok(view)
}

/// What a payer may conclude from one `agentOf` answer about one payment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PayeeCheck {
    /// Active, has a wallet, and the wallet is `pay_to`.
    Pays,
    NotRegistered,
    Revoked,
    NoWallet,
    /// Active with a wallet, but `pay_to` is another address.
    NotAgentWallet,
    /// The answer is for another token id.
    WrongAgent,
}

/// The payee rule, in one place. Order matters only for which reason is
/// reported: every answer but `Pays` refuses.
pub fn check_payee(
    answer: Option<&AgentView>,
    asked: AgentTokenId,
    pay_to: &AccountAddress,
) -> PayeeCheck {
    let Some(view) = answer else {
        return PayeeCheck::NotRegistered;
    };
    if view.token_id != asked {
        return PayeeCheck::WrongAgent;
    }
    if view.status != AgentStatus::Active {
        return PayeeCheck::Revoked;
    }
    match view.agent_wallet {
        None => PayeeCheck::NoWallet,
        Some(wallet) if wallet != *pay_to => PayeeCheck::NotAgentWallet,
        Some(_) => PayeeCheck::Pays,
    }
}

#[cfg(test)]
mod tests;
