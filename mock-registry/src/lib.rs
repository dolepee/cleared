//! Test-only registry that mirrors the **live** CIS-8004 instance on testnet,
//! not the idealised spec. It exists so local chain tests cannot pass against an
//! ABI the real registry does not accept:
//!
//! - `agentOf` and `getAgentWalletNonce` take an `AgentTokenId`: one tag byte
//!   `0x08` followed by the token id as a little-endian u64 (nine bytes). An
//!   eight-byte id is rejected, exactly as the live instance rejects it.
//! - `agentOf` returns a record with a leading version byte, matching what the
//!   deployed instance actually returns.
//! - `getAgentWalletNonce` returns a version byte followed by the u64.

#![no_std]
use concordium_std::*;

#[derive(Serial, Deserial, SchemaType, Clone)]
pub struct Agent {
    pub token_id: u64,
    pub owner: AccountAddress,
    pub status: u8,
    pub wallet_nonce: u64,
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

#[derive(Serial, Deserial, SchemaType, Clone)]
pub struct NonceView {
    pub version: u8,
    pub nonce: u64,
}

#[derive(Serial, Deserial, SchemaType)]
pub struct State {
    pub agents: Vec<Agent>,
    pub registered_at: Timestamp,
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
    })
}

#[derive(Serial, Deserial, SchemaType)]
pub struct SetAgentParam {
    pub token_id: u64,
    pub owner: AccountAddress,
    pub status: u8,
    pub wallet_nonce: u64,
}

#[receive(contract = "mock_registry", name = "setAgent", parameter = "SetAgentParam", mutable)]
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
    });
    Ok(())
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
        agent_wallet: Some(agent.owner),
        status: agent.status,
        registered_at: host.state().registered_at,
        revoked_at: None,
        revocation_reason: None,
        trailing: 0,
    })
}

#[receive(
    contract = "mock_registry",
    name = "getAgentWalletNonce",
    parameter = "AgentTokenId",
    return_value = "NonceView",
    error = "RegistryError"
)]
fn wallet_nonce(ctx: &ReceiveContext, host: &Host<State>) -> Result<NonceView, RegistryError> {
    let parsed: AgentTokenId = ctx.parameter_cursor().get().map_err(|_| RegistryError::Malformed)?;
    let token_id = AgentTokenId::id_of(parsed)?;
    let agent = host
        .state()
        .agents
        .iter()
        .find(|a| a.token_id == token_id)
        .ok_or(RegistryError::NotFound(token_id, host.state().agents.len() as u32))?;
    Ok(NonceView {
        version: 1,
        nonce: agent.wallet_nonce,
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
    Ok(())
}
