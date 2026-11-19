//! Cleared — creator-approved licence extension.
//!
//! A creator publishes a fixed offer. A buyer purchases it. Inside that same
//! transaction the contract reads the creator's CIS-8004 agent: still owned by
//! the creator, still active, wallet-set nonce unchanged. Only then is the grant
//! written and the creator paid.

#![no_std]
use concordium_std::*;

pub type OfferId = u64;

#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Offer {
    pub creator: AccountAddress,
    pub agent_token_id: u64,
    pub expected_wallet_nonce: u64,
    pub asset_hash: [u8; 32],
    pub scope: String,
    pub price: Amount,
    pub expiry: Timestamp,
    pub active: bool,
    pub purchased_by: Option<AccountAddress>,
}

#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    pub offer_id: OfferId,
    pub buyer: AccountAddress,
    pub creator: AccountAddress,
    pub asset_hash: [u8; 32],
    pub scope: String,
    pub paid: Amount,
    pub granted_at: Timestamp,
}

#[derive(Serial, Deserial, SchemaType)]
pub struct State {
    pub registry: ContractAddress,
    pub offers: Vec<Offer>,
    pub grants: Vec<Grant>,
    pub next_offer: OfferId,
}

#[derive(Serial, Deserial, SchemaType)]
pub struct InitParam {
    /// Registry contract address.
    pub registry: ContractAddress,
    /// The registry's contract name, used only when building receive names for tooling.
    pub registry_contract: String,
}

#[init(contract = "cleared", parameter = "InitParam")]
fn init(ctx: &InitContext, _state_builder: &mut StateBuilder) -> InitResult<State> {
    let param: InitParam = ctx.parameter_cursor().get()?;
    Ok(State {
        registry: param.registry,
        offers: Vec::new(),
        grants: Vec::new(),
        next_offer: 0,
    })
}

#[derive(Serial, Deserial, SchemaType)]
pub struct CreateOfferParam {
    pub agent_token_id: u64,
    pub expected_wallet_nonce: u64,
    pub asset_hash: [u8; 32],
    pub scope: String,
    pub price: Amount,
    pub expiry: Timestamp,
}

#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType, Reject)]
pub enum CreateOfferError {
    MalformedParameter,
    ExpiryInPast,
    ScopeTooLong,
    ContractSender,
}

#[receive(contract = "cleared", name = "createOffer", parameter = "CreateOfferParam", error = "CreateOfferError", mutable)]
fn create_offer(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), CreateOfferError> {
    let param: CreateOfferParam = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| CreateOfferError::MalformedParameter)?;
    if param.expiry <= ctx.metadata().slot_time() {
        return Err(CreateOfferError::ExpiryInPast);
    }
    if param.scope.len() > 128 {
        return Err(CreateOfferError::ScopeTooLong);
    }
    let creator = match ctx.sender() {
        Address::Account(a) => a,
        Address::Contract(_) => return Err(CreateOfferError::ContractSender),
    };
    let id = host.state().next_offer;
    host.state_mut().offers.push(Offer {
        creator,
        agent_token_id: param.agent_token_id,
        expected_wallet_nonce: param.expected_wallet_nonce,
        asset_hash: param.asset_hash,
        scope: param.scope,
        price: param.price,
        expiry: param.expiry,
        active: true,
        purchased_by: None,
    });
    host.state_mut().next_offer = id + 1;
    Ok(())
}

#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType, Reject)]
pub enum PurchaseError {
    UnknownOffer,
    NotActive,
    Expired,
    AlreadyPurchased,
    WrongAmount,
    RegistryCallFailed,
    AgentDecodeFailed,
    HostCallError,
    CalleeRejected,
    MissingEntrypoint,
    NoResponse,
    AgentNotActive,
    OwnerMismatch,
    NonceMismatch,
    ContractSender,
    TransferFailed,
}

/// The wire shape of the registry's agent record, in its own order.
#[derive(Deserial)]
pub struct AgentViewWire {
    pub version: u8,
    pub token_tag: u8,
    pub token_id: u64,
    pub owner: AccountAddress,
    pub agent_uri: Option<String>,
    pub metadata_hash: Option<[u8; 32]>,
    pub external_reference: Option<(ContractAddress, u8, String)>,
    pub agent_wallet: Option<AccountAddress>,
    pub status: u8,
    pub registered_at: Timestamp,
    pub revoked_at: Option<Timestamp>,
    pub revocation_reason: Option<String>,
}

/// Same record without a leading version byte.
#[derive(Deserial)]
pub struct AgentViewPlain {
    pub token_tag: u8,
    pub token_id: u64,
    pub owner: AccountAddress,
    pub agent_uri: Option<String>,
    pub metadata_hash: Option<[u8; 32]>,
    pub external_reference: Option<(ContractAddress, u8, String)>,
    pub agent_wallet: Option<AccountAddress>,
    pub status: u8,
    pub registered_at: Timestamp,
    pub revoked_at: Option<Timestamp>,
    pub revocation_reason: Option<String>,
}

/// The two facts this contract relies on.
pub struct AgentFacts {
    pub owner: AccountAddress,
    pub status: u8,
}

#[receive(contract = "cleared", name = "purchase", parameter = "u64", payable, error = "PurchaseError", mutable)]
fn purchase(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount) -> Result<(), PurchaseError> {
    let offer_id: u64 = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| PurchaseError::UnknownOffer)?;
    let now = ctx.metadata().slot_time();

    let (creator, token_id, expected_nonce, price, scope, asset_hash) = {
        let index = offer_index(offer_id)?;
        let offer = host
            .state()
            .offers
            .get(index)
            .ok_or(PurchaseError::UnknownOffer)?;
        if offer.purchased_by.is_some() {
            return Err(PurchaseError::AlreadyPurchased);
        }
        if !offer.active {
            return Err(PurchaseError::NotActive);
        }
        if offer.expiry <= now {
            return Err(PurchaseError::Expired);
        }
        (
            offer.creator,
            offer.agent_token_id,
            offer.expected_wallet_nonce,
            offer.price,
            offer.scope.clone(),
            offer.asset_hash,
        )
    };

    if amount != price {
        return Err(PurchaseError::WrongAmount);
    }

    // The registry read is the gate: same execution as payment, no fallback.
    let registry = host.state().registry;
    let agent = read_agent(host, &registry, token_id)?;
    if agent.status != 0 {
        return Err(PurchaseError::AgentNotActive);
    }
    if agent.owner != creator {
        return Err(PurchaseError::OwnerMismatch);
    }
    let nonce = read_wallet_nonce(host, &registry, token_id)?;
    if nonce != expected_nonce {
        return Err(PurchaseError::NonceMismatch);
    }

    let buyer = match ctx.sender() {
        Address::Account(a) => a,
        Address::Contract(_) => return Err(PurchaseError::ContractSender),
    };

    host.state_mut().grants.push(Grant {
        offer_id,
        buyer,
        creator,
        asset_hash,
        scope,
        paid: price,
        granted_at: now,
    });
    if let Ok(index) = offer_index(offer_id) {
        if let Some(offer) = host.state_mut().offers.get_mut(index) {
            offer.purchased_by = Some(buyer);
            offer.active = false;
        }
    }
    host.invoke_transfer(&creator, price)
        .map_err(|_| PurchaseError::TransferFailed)?;
    Ok(())
}

#[receive(contract = "cleared", name = "revokeOffer", parameter = "u64", error = "PurchaseError", mutable)]
fn revoke_offer(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), PurchaseError> {
    let offer_id: u64 = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| PurchaseError::UnknownOffer)?;
    let sender = match ctx.sender() {
        Address::Account(a) => a,
        Address::Contract(_) => return Err(PurchaseError::ContractSender),
    };
    let index = offer_index(offer_id)?;
    let offer = host
        .state_mut()
        .offers
        .get_mut(index)
        .ok_or(PurchaseError::UnknownOffer)?;
    if offer.creator != sender {
        return Err(PurchaseError::OwnerMismatch);
    }
    if offer.purchased_by.is_some() {
        return Err(PurchaseError::AlreadyPurchased);
    }
    offer.active = false;
    Ok(())
}

#[receive(contract = "cleared", name = "getGrant", parameter = "u64", return_value = "Grant", error = "PurchaseError")]
fn get_grant(ctx: &ReceiveContext, host: &Host<State>) -> Result<Grant, PurchaseError> {
    let offer_id: u64 = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| PurchaseError::UnknownOffer)?;
    // Grants are appended in purchase order, which need not match offer ids:
    // find the grant by its offer id rather than by position.
    host.state()
        .grants
        .iter()
        .find(|g| g.offer_id == offer_id)
        .cloned()
        .ok_or(PurchaseError::UnknownOffer)
}

#[receive(contract = "cleared", name = "getOffer", parameter = "u64", return_value = "Offer", error = "PurchaseError")]
fn get_offer(ctx: &ReceiveContext, host: &Host<State>) -> Result<Offer, PurchaseError> {
    let offer_id: u64 = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| PurchaseError::UnknownOffer)?;
    let index = offer_index(offer_id)?;
    host.state()
        .offers
        .get(index)
        .cloned()
        .ok_or(PurchaseError::UnknownOffer)
}

#[receive(contract = "cleared", name = "getRegistry", return_value = "ContractAddress")]
fn get_registry(_ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<ContractAddress> {
    Ok(host.state().registry)
}

/// Diagnostic: which record layout does the live registry actually return?
/// 1 = leading version byte, 2 = plain, 3 = neither, 4 = call failed.
#[receive(contract = "cleared", name = "probe", parameter = "u64", return_value = "u8")]
fn probe(ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<u8> {
    let token_id: u64 = ctx.parameter_cursor().get()?;
    let registry = host.state().registry;
    let param = token_param(token_id);
    let raw = |host: &Host<State>| -> Result<ExternCallResponse, u8> {
        match host.invoke_contract_raw_read_only(
            &registry,
            Parameter::new_unchecked(&param),
            EntrypointName::new_unchecked("agentOf"),
            Amount::zero(),
        ) {
            Ok(Some(rv)) => Ok(rv),
            _ => Err(4u8),
        }
    };
    let mut first = match raw(host) { Ok(rv) => rv, Err(c) => return Ok(c) };
    let with_version: Result<AgentViewWire, _> = first.get();
    if with_version.is_ok() {
        return Ok(1);
    }
    let mut second = match raw(host) { Ok(rv) => rv, Err(c) => return Ok(c) };
    let plain: Result<AgentViewPlain, _> = second.get();
    if plain.is_ok() {
        return Ok(2);
    }
    Ok(3)
}

// --- registry reads -------------------------------------------------------

/// Offer ids are u64 on the wire but index a vector, so reject anything that
/// does not fit rather than truncating and addressing a different offer.
fn offer_index(offer_id: u64) -> Result<usize, PurchaseError> {
    usize::try_from(offer_id).map_err(|_| PurchaseError::UnknownOffer)
}

/// AgentTokenId wire form: 1 byte with value 8, then the id as a u64.
fn token_param(token_id: u64) -> Vec<u8> {
    let mut v = Vec::with_capacity(9);
    v.push(8u8);
    v.extend_from_slice(&token_id.to_le_bytes());
    v
}

fn invoke_call(
    host: &mut Host<State>,
    registry: &ContractAddress,
    entrypoint: &str,
    param: Vec<u8>,
) -> Result<ExternCallResponse, PurchaseError> {
    let ep = EntrypointName::new_unchecked(entrypoint);
    match host.invoke_contract_raw_read_only(registry, Parameter::new_unchecked(&param), ep, Amount::zero()) {
        Ok(Some(response)) => Ok(response),
        Ok(None) => Err(PurchaseError::NoResponse),
        Err(CallContractError::LogicReject { .. }) => Err(PurchaseError::CalleeRejected),
        Err(CallContractError::MissingContract) => Err(PurchaseError::RegistryCallFailed),
        Err(CallContractError::MissingEntrypoint) => Err(PurchaseError::MissingEntrypoint),
        Err(_) => Err(PurchaseError::HostCallError),
    }
}

fn read_agent(
    host: &mut Host<State>,
    registry: &ContractAddress,
    token_id: u64,
) -> Result<AgentFacts, PurchaseError> {
    let mut first = invoke_call(host, registry, "agentOf", token_param(token_id))?;
    let with_version: Result<AgentViewWire, _> = first.get();
    if let Ok(view) = with_version {
        if view.token_tag == 8 && view.token_id == token_id {
            return Ok(AgentFacts { owner: view.owner, status: view.status });
        }
    }
    let mut second = invoke_call(host, registry, "agentOf", token_param(token_id))?;
    let plain: Result<AgentViewPlain, _> = second.get();
    match plain {
        Ok(view) if view.token_tag == 8 && view.token_id == token_id => {
            Ok(AgentFacts { owner: view.owner, status: view.status })
        }
        _ => Err(PurchaseError::AgentDecodeFailed),
    }
}

fn read_wallet_nonce(
    host: &mut Host<State>,
    registry: &ContractAddress,
    token_id: u64,
) -> Result<u64, PurchaseError> {
    let mut response = invoke_call(host, registry, "getAgentWalletNonce", token_param(token_id))?;
    // The deployed registry frames its answer with one version byte. If the frame
    // is there, its tag decides: a 9-byte answer is never re-read as a bare u64,
    // because that would silently drop the last byte.
    let framed: Result<[u8; 9], _> = response.get();
    if let Ok(bytes) = framed {
        // The frame must be the whole answer. A fixed-size read would happily
        // take the first nine bytes of a longer response and drop the rest, so
        // ask for one more byte: any byte at all means the shape is not ours.
        let trailing: Result<u8, _> = response.get();
        if trailing.is_ok() {
            return Err(PurchaseError::AgentDecodeFailed);
        }
        return decode_wallet_nonce_response(&bytes);
    }
    // Older registry builds answered with a bare u64 and are still understood,
    // but only when the answer is exactly that long.
    let mut again = invoke_call(host, registry, "getAgentWalletNonce", token_param(token_id))?;
    let bytes: [u8; 8] = again.get().map_err(|_| PurchaseError::AgentDecodeFailed)?;
    let trailing: Result<u8, _> = again.get();
    if trailing.is_ok() {
        return Err(PurchaseError::AgentDecodeFailed);
    }
    decode_wallet_nonce_response(&bytes)
}

/// The version byte the deployed registry puts before its nonce.
const NONCE_FRAME_VERSION: u8 = 1;

/// The registry's nonce answer, decoded strictly.
///
/// The deployed registry answers `01` followed by a little-endian u64. A `00`
/// frame means the agent has no wallet set, and any other tag is a shape we
/// cannot interpret; both are refused rather than guessed, because a wrong nonce
/// either buys against a stale pin or rejects a purchase that should go through.
/// A bare 8-byte u64 is still accepted: that is the pre-framing shape older
/// registry builds answer with.
///
/// Exported so the tests can pin every shape without a chain that can emit them.
pub fn decode_wallet_nonce_response(bytes: &[u8]) -> Result<u64, PurchaseError> {
    match bytes.len() {
        9 if bytes[0] == NONCE_FRAME_VERSION => {
            let mut nonce = [0u8; 8];
            nonce.copy_from_slice(&bytes[1..9]);
            Ok(u64::from_le_bytes(nonce))
        }
        8 => {
            let mut nonce = [0u8; 8];
            nonce.copy_from_slice(bytes);
            Ok(u64::from_le_bytes(nonce))
        }
        _ => Err(PurchaseError::AgentDecodeFailed),
    }
}
