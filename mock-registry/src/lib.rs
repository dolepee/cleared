//! Test-only registry that mirrors the **live** CIS-8004 instance on testnet,
//! not the idealised spec. It exists so local chain tests cannot pass against an
//! ABI the real registry does not accept:
//!
//! - `agentOf`, `getAgentWallet` and `getAgentWalletNonce` take an `AgentTokenId`: one tag byte
//!   `0x08` followed by the token id as a little-endian u64 (nine bytes). An
//!   eight-byte id is rejected, exactly as the live instance rejects it.
//! - `agentOf` returns a record with a leading version byte, matching what the
//!   deployed instance actually returns.
//! - `getAgentWalletNonce` returns a version byte followed by the u64.
//! - `getAgentWallet` returns a tagged optional account address.
//!
//! The nonce answer's *shape* can be changed with `setNonceShape`, so contract
//! tests can prove the decoder handles the older bare-u64 answer and refuses a
//! frame longer than nine bytes. A deployed registry does neither; this is the
//! test fixture standing in for shapes the real chain cannot be asked for.

#![no_std]
use concordium_std::*;

#[derive(Serial, Deserial, SchemaType, Clone)]
pub struct Agent {
    pub token_id: u64,
    pub owner: AccountAddress,
    pub status: u8,
    pub wallet_nonce: u64,
    pub wallet: Option<AccountAddress>,
}

/// Wire form of a token id: tag 8, then the id.
#[derive(Serial, Deserial, SchemaType, Clone, Copy)]
pub struct AgentTokenId {
    pub tag: u8,
    pub id: u64,
}

impl AgentTokenId {
    fn id_of(parsed: AgentTokenId) -> Result<u64, RegistryError> {
        if parsed.tag != 8 {
            return Err(RegistryError::Malformed);
        }
        Ok(parsed.id)
    }
}

#[derive(Serial, Deserial, SchemaType, Clone)]
pub struct ExtRef {
    pub contract: ContractAddress,
    pub kind: u8,
    pub key: String,
}

/// The record shape the deployed instance returns, leading version byte included.
#[derive(Serial, Deserial, SchemaType, Clone)]
pub struct LiveAgentView {
    pub version: u8,
    pub token_tag: u8,
    pub token_id: u64,
    pub owner_account: AccountAddress,
    pub agent_uri: Option<String>,
    pub metadata_hash: Option<[u8; 32]>,
    pub external_reference: Option<ExtRef>,
    pub agent_wallet: Option<AccountAddress>,
    pub status: u8,
    pub registered_at: Timestamp,
    pub revoked_at: Option<Timestamp>,
    pub revocation_reason: Option<String>,
    pub trailing: u32,
}

#[derive(Serial, Deserial, SchemaType)]
pub struct State {
    pub agents: Vec<Agent>,
    pub registered_at: Timestamp,
    /// 1 = the deployed `version + u64` frame, 0 = the older bare u64.
    pub nonce_framing: u8,
    /// Test-only: one extra byte after the nonce, to prove longer frames are refused.
    pub nonce_trailing: Option<u8>,
}

#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType, Reject)]
pub enum RegistryError {
    Malformed,
    NotFound(u64, u32),
}

#[init(contract = "mock_registry")]
fn init(ctx: &InitContext, _state_builder: &mut StateBuilder) -> InitResult<State> {
    Ok(State {
        agents: Vec::new(),
        registered_at: ctx.metadata().slot_time(),
        nonce_framing: 1,
        nonce_trailing: None,
    })
}

#[derive(Serial, Deserial, SchemaType)]
pub struct SetAgentParam {
    pub token_id: u64,
    pub owner: AccountAddress,
    pub status: u8,
    pub wallet_nonce: u64,
}

#[derive(Serial, Deserial, SchemaType)]
pub struct SetNonceShapeParam {
    pub framing: u8,
    pub trailing: Option<u8>,
}

/// Test-only: choose what shape `getAgentWalletNonce` answers with.
#[receive(contract = "mock_registry", name = "setNonceShape", parameter = "SetNonceShapeParam", mutable)]
fn set_nonce_shape(ctx: &ReceiveContext, host: &mut Host<State>) -> ReceiveResult<()> {
    let p: SetNonceShapeParam = ctx.parameter_cursor().get()?;
    if p.framing > 1 {
        return Err(RegistryError::Malformed.into());
    }
    let state = host.state_mut();
    state.nonce_framing = p.framing;
    state.nonce_trailing = p.trailing;
    Ok(())
}

#[receive(
    contract = "mock_registry",
    name = "setAgent",
    parameter = "SetAgentParam",
    mutable
)]
fn set_agent(ctx: &ReceiveContext, host: &mut Host<State>) -> ReceiveResult<()> {
    let p: SetAgentParam = ctx.parameter_cursor().get()?;
    let state = host.state_mut();
    if let Some(a) = state.agents.iter_mut().find(|a| a.token_id == p.token_id) {
        a.owner = p.owner;
        a.status = p.status;
        a.wallet_nonce = p.wallet_nonce;
        return Ok(());
    }
    state.agents.push(Agent {
        token_id: p.token_id,
        owner: p.owner,
        status: p.status,
        wallet_nonce: p.wallet_nonce,
        wallet: Some(p.owner),
    });
    Ok(())
}

#[derive(Serial, Deserial, SchemaType)]
pub struct SetAgentWalletParam {
    pub token_id: u64,
    pub wallet: Option<AccountAddress>,
}

#[receive(contract = "mock_registry", name = "setAgentWallet", parameter = "SetAgentWalletParam", mutable)]
fn set_agent_wallet(ctx: &ReceiveContext, host: &mut Host<State>) -> ReceiveResult<()> {
    let param: SetAgentWalletParam = ctx.parameter_cursor().get()?;
    let agent = host.state_mut().agents.iter_mut().find(|agent| agent.token_id == param.token_id)
        .ok_or(RegistryError::NotFound(param.token_id, 0))?;
    // CIS-8004 invalidates the prior wallet pin after every successful set,
    // including when the owner later restores a previously registered wallet.
    agent.wallet_nonce = agent.wallet_nonce.checked_add(1).ok_or(RegistryError::Malformed)?;
    agent.wallet = param.wallet;
    Ok(())
}

#[receive(contract = "mock_registry", name = "getAgentWallet", parameter = "AgentTokenId", return_value = "Option<AccountAddress>", error = "RegistryError")]
fn get_agent_wallet(ctx: &ReceiveContext, host: &Host<State>) -> Result<Option<AccountAddress>, RegistryError> {
    let parsed: AgentTokenId = ctx.parameter_cursor().get().map_err(|_| RegistryError::Malformed)?;
    let token_id = AgentTokenId::id_of(parsed)?;
    Ok(host.state().agents.iter().find(|agent| agent.token_id == token_id).and_then(|agent| agent.wallet))
}

#[receive(
    contract = "mock_registry",
    name = "agentOf",
    parameter = "AgentTokenId",
    return_value = "LiveAgentView",
    error = "RegistryError"
)]
fn agent_of(ctx: &ReceiveContext, host: &Host<State>) -> Result<LiveAgentView, RegistryError> {
    let parsed: AgentTokenId = ctx.parameter_cursor().get().map_err(|_| RegistryError::Malformed)?;
    let token_id = AgentTokenId::id_of(parsed)?;
    let agent = host
        .state()
        .agents
        .iter()
        .find(|a| a.token_id == token_id)
        .ok_or(RegistryError::NotFound(token_id, host.state().agents.len() as u32))?;
    Ok(LiveAgentView {
        version: 1,
        token_tag: 8,
        token_id: agent.token_id,
        owner_account: agent.owner,
        agent_uri: None,
        metadata_hash: None,
        external_reference: None,
        agent_wallet: agent.wallet,
        status: agent.status,
        registered_at: host.state().registered_at,
        revoked_at: None,
        revocation_reason: None,
        trailing: 0,
    })
}

/// The nonce answer, in whichever shape the test asked for. Serialised by hand
/// because the length is not fixed: the deployed frame is nine bytes, the older
/// shape is eight, and a test can append a tenth to prove the contract refuses it.
/// The schema says "bytes", which is exactly what this is.
pub struct NonceReply {
    pub framing: u8,
    pub version: u8,
    pub nonce: u64,
    pub trailing: Option<u8>,
}

impl Serial for NonceReply {
    fn serial<W: Write>(&self, out: &mut W) -> Result<(), W::Err> {
        if self.framing == 1 {
            out.write_u8(self.version)?;
        }
        out.write_u64(self.nonce)?;
        if let Some(byte) = self.trailing {
            out.write_u8(byte)?;
        }
        Ok(())
    }
}

impl concordium_std::schema::SchemaType for NonceReply {
    fn get_type() -> concordium_std::schema::Type {
        use concordium_std::schema::{SizeLength, Type};
        Type::List(SizeLength::U8, Box::new(Type::U8))
    }
}

#[receive(
    contract = "mock_registry",
    name = "getAgentWalletNonce",
    parameter = "AgentTokenId",
    return_value = "NonceReply",
    error = "RegistryError"
)]
fn wallet_nonce(ctx: &ReceiveContext, host: &Host<State>) -> Result<NonceReply, RegistryError> {
    let parsed: AgentTokenId = ctx.parameter_cursor().get().map_err(|_| RegistryError::Malformed)?;
    let token_id = AgentTokenId::id_of(parsed)?;
    let agent = host
        .state()
        .agents
        .iter()
        .find(|a| a.token_id == token_id)
        .ok_or(RegistryError::NotFound(token_id, host.state().agents.len() as u32))?;
    Ok(NonceReply {
        framing: host.state().nonce_framing,
        version: 1,
        nonce: agent.wallet_nonce,
        trailing: host.state().nonce_trailing,
    })
}

#[derive(Serial, Deserial, SchemaType)]
pub struct TransferParam {
    pub token_tag: u8,
    pub token_id: u64,
    pub amount: u64,
    pub from: Address,
    pub to: Address,
}

/// CIS-2-shaped transfer: moves ownership and bumps the wallet-set nonce, which
/// is what the live registry does on every transfer.
#[receive(contract = "mock_registry", name = "transfer", parameter = "TransferParam", error = "RegistryError", mutable)]
fn transfer(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), RegistryError> {
    let p: TransferParam = ctx.parameter_cursor().get().map_err(|_| RegistryError::Malformed)?;
    if p.token_tag != 8 || p.amount != 1 {
        return Err(RegistryError::Malformed);
    }
    let new_owner = match p.to {
        Address::Account(a) => a,
        Address::Contract(_) => return Err(RegistryError::Malformed),
    };
    let agent = host
        .state_mut()
        .agents
        .iter_mut()
        .find(|a| a.token_id == p.token_id)
        .ok_or(RegistryError::NotFound(p.token_id, 0))?;
    agent.owner = new_owner;
    agent.wallet_nonce += 1;
    agent.wallet = None;
    Ok(())
}
