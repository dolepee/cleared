//! Cleared v2 — delegated licence purchase.
//!
//! Two parties, two authorities, one transaction.
//!
//! * A creator publishes a fixed offer for an asset and a term set, and the
//!   offer carries the SHA-256 digest of the creator's terms document.
//! * An agency funds a single-use mandate: escrow, an approved term set, a
//!   price cap, a named agent account, and a redemption deadline.
//! * The agent redeems one offer that reproduces the approved terms exactly,
//!   at or below the cap, before the deadline. Inside that same execution the
//!   contract reads the creator's CIS-8004 agent: still owned by the creator,
//!   still active, wallet-set nonce unchanged. Only then is the grant written
//!   and the creator paid.
//!
//! The licence window (`runStart`–`runEnd`) is a property of the terms. The
//! redemption deadline (`redeemBy`) is a property of the mandate. They are
//! separate fields and never interchangeable: one says when the ad may run, the
//! other says when the agency's money stops being claimable and becomes refundable.
//!
//! The buyer-authority build adds a registry pin to the mandate and grant and
//! indexes each agency's authorization by its exact campaign scope. It uses a
//! separate contract instance with its own state and mandate schema.

#![no_std]
use concordium_std::*;

pub type OfferId = u64;
pub type MandateId = u64;

/// The exact grant of rights both sides agree to.
///
/// `terms_digest` is the SHA-256 of the canonical `cleared.terms/1` bytes built
/// from the other fields, and the contract recomputes it on every submission:
/// an offer or mandate whose digest does not match its own fields is refused.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Terms {
    pub creator: AccountAddress,
    pub agent_token_id: u64,
    pub expected_wallet_nonce: u64,
    pub asset_hash: [u8; 32],
    pub licensee: [u8; 32],
    pub channel: String,
    pub territory: String,
    pub run_start: Timestamp,
    pub run_end: Timestamp,
    pub terms_digest: [u8; 32],
}

#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Offer {
    pub terms: Terms,
    pub price: Amount,
    pub expiry: Timestamp,
    pub active: bool,
    pub purchased_by: Option<AccountAddress>,
}

#[cfg(feature = "buyer-authority")]
#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuyerAuthority {
    pub token_id: u64,
    pub wallet_nonce: u64,
}

/// Agency-funded, single-use authority to buy one matching offer.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Mandate {
    /// Pays the escrow and receives any refund. Never the agent.
    pub principal: AccountAddress,
    /// The only account that may redeem this mandate.
    pub agent: AccountAddress,
    pub terms: Terms,
    pub max_price: Amount,
    /// Exclusive deadline for redemption. Separate from the licence window in `terms`.
    pub redeem_by: Timestamp,
    pub redeemed_offer: Option<OfferId>,
    pub refunded: bool,
    #[cfg(feature = "buyer-authority")]
    pub buyer: BuyerAuthority,
}

/// The record a client verifies before releasing the ad.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    pub offer_id: OfferId,
    pub mandate_id: MandateId,
    pub principal: AccountAddress,
    pub agent: AccountAddress,
    pub creator: AccountAddress,
    /// The seller agent the contract read at redemption, and the wallet nonce it
    /// pinned. Both are inside `terms_digest`; carrying them here lets a verifier
    /// rebuild the digest from the grant alone, without a second chain read.
    pub agent_token_id: u64,
    pub expected_wallet_nonce: u64,
    pub licensee: [u8; 32],
    pub asset_hash: [u8; 32],
    pub terms_digest: [u8; 32],
    pub channel: String,
    pub territory: String,
    pub run_start: Timestamp,
    pub run_end: Timestamp,
    pub paid: Amount,
    pub granted_at: Timestamp,
    #[cfg(feature = "buyer-authority")]
    pub buyer: BuyerAuthority,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "StateApi")]
pub struct State {
    pub registry: ContractAddress,
    // Keep individual records outside the root state so each call reads and
    // writes only the offers, mandates and grants it needs.
    pub offers: StateMap<OfferId, Offer>,
    pub mandates: StateMap<MandateId, Mandate>,
    pub grants: StateMap<OfferId, Grant>,
    pub next_offer: OfferId,
    pub next_mandate: MandateId,
    /// Creator permits already spent, keyed by the SHA-256 of the exact signed
    /// bytes. A permit authorises one offer; a repeat submission is refused
    /// here instead of relying on the signature, which stays valid until the
    /// permit expires.
    pub consumed_permits: StateMap<[u8; 32], Timestamp>,
    /// The latest mandate for the agency's exact authorization. Replacement
    /// requires a refund of the indexed mandate without settlement.
    #[cfg(feature = "buyer-authority")]
    pub purchase_mandates: StateMap<[u8; 32], MandateId>,
}

#[derive(Serial, Deserial, SchemaType)]
pub struct InitParam {
    /// Registry contract address.
    pub registry: ContractAddress,
    /// The registry's contract name, used only when building receive names for tooling.
    pub registry_contract: String,
}

#[init(contract = "cleared", parameter = "InitParam")]
fn init(ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    let param: InitParam = ctx.parameter_cursor().get()?;
    Ok(State {
        registry: param.registry,
        offers: state_builder.new_map(),
        mandates: state_builder.new_map(),
        grants: state_builder.new_map(),
        next_offer: 0,
        next_mandate: 0,
        consumed_permits: state_builder.new_map(),
        #[cfg(feature = "buyer-authority")]
        purchase_mandates: state_builder.new_map(),
    })
}

// --- canonical terms bytes ------------------------------------------------

/// The `cleared.terms/1` document, byte for byte.
///
/// ```text
/// "CLEAREDTERMS1\n"            14 bytes
/// version                      u8   = 1
/// creator                      32   raw account address
/// agent_token_id               u64  little-endian
/// expected_wallet_nonce        u64  little-endian
/// asset_hash                   32
/// licensee                     32
/// channel_len                  u32  little-endian
/// channel                      channel_len bytes, UTF-8
/// territory_len                u32  little-endian
/// territory                    territory_len bytes, UTF-8
/// run_start_ms                 u64  little-endian
/// run_end_ms                   u64  little-endian
/// ```
///
/// SHA-256 of exactly these bytes is `terms_digest`. Anything not listed here —
/// price, expiry, principal, agent, the document's own signature — is outside
/// the digest on purpose, so the same creator-approved terms can back several
/// offers at different prices and several mandates from different agencies.
pub const TERMS_MAGIC: &[u8; 14] = b"CLEAREDTERMS1\n";
pub const TERMS_VERSION: u8 = 1;

fn terms_bytes(terms: &Terms) -> Vec<u8> {
    let mut out = Vec::with_capacity(160);
    out.extend_from_slice(TERMS_MAGIC);
    out.push(TERMS_VERSION);
    out.extend_from_slice(terms.creator.as_ref());
    out.extend_from_slice(&terms.agent_token_id.to_le_bytes());
    out.extend_from_slice(&terms.expected_wallet_nonce.to_le_bytes());
    append_scope_bytes(&mut out, terms);
    out
}

fn append_scope_bytes(out: &mut Vec<u8>, terms: &Terms) {
    out.extend_from_slice(&terms.asset_hash);
    out.extend_from_slice(&terms.licensee);
    let channel = terms.channel.as_bytes();
    out.extend_from_slice(&(channel.len() as u32).to_le_bytes());
    out.extend_from_slice(channel);
    let territory = terms.territory.as_bytes();
    out.extend_from_slice(&(territory.len() as u32).to_le_bytes());
    out.extend_from_slice(territory);
    out.extend_from_slice(&terms.run_start.timestamp_millis().to_le_bytes());
    out.extend_from_slice(&terms.run_end.timestamp_millis().to_le_bytes());
}

#[cfg(feature = "buyer-authority")]
fn purchase_key(principal: AccountAddress, terms: &Terms) -> [u8; 32] {
    let mut out = b"CLEARED-PURCHASE-V1\n".to_vec();
    out.extend_from_slice(&principal.get_canonical_address().0);
    out.extend_from_slice(&terms.creator.get_canonical_address().0);
    append_scope_bytes(&mut out, terms);
    ExternCryptoPrimitives.hash_sha2_256(&out).0
}

/// Recompute the digest and compare.
///
/// The chain provides SHA-256 as a host function, so the digest is checked here
/// rather than trusted: an offer or mandate whose digest does not match its own
/// fields is refused at creation.
fn digest_matches(terms: &Terms) -> bool {
    let digest = ExternCryptoPrimitives.hash_sha2_256(&terms_bytes(terms));
    digest.0 == terms.terms_digest
}

fn terms_well_formed(terms: &Terms) -> bool {
    terms.channel.len() <= 32
        && terms.territory.len() <= 32
        && !terms.channel.is_empty()
        && !terms.territory.is_empty()
        && terms.run_start.timestamp_millis() < terms.run_end.timestamp_millis()
}

// --- createOffer ----------------------------------------------------------

#[derive(Serial, Deserial, SchemaType)]
pub struct CreateOfferParam {
    pub terms: Terms,
    pub price: Amount,
    pub expiry: Timestamp,
}

#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType, Reject)]
pub enum CreateOfferError {
    MalformedParameter,
    ExpiryInPast,
    RunWindowInvalid,
    StringTooLong,
    CreatorMismatch,
    TermsDigestMismatch,
    ContractSender,
    IdExhausted,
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
    if !terms_well_formed(&param.terms) {
        return Err(CreateOfferError::RunWindowInvalid);
    }
    let creator = match ctx.sender() {
        Address::Account(a) => a,
        Address::Contract(_) => return Err(CreateOfferError::ContractSender),
    };
    // The offer's creator is the sender, not a claim in the parameter. A creator
    // is the only account that can publish terms for its own agent.
    if param.terms.creator != creator {
        return Err(CreateOfferError::CreatorMismatch);
    }
    if !digest_matches(&param.terms) {
        return Err(CreateOfferError::TermsDigestMismatch);
    }
    let state = host.state_mut();
    let id = state.next_offer;
    state.next_offer = id.checked_add(1).ok_or(CreateOfferError::IdExhausted)?;
    let _ = state.offers.insert(id, Offer {
        terms: param.terms,
        price: param.price,
        expiry: param.expiry,
        active: true,
        purchased_by: None,
    });
    Ok(())
}

// --- createOfferWithPermit ------------------------------------------------

/// The domain string the creator signs, so a permit cannot be replayed into
/// another contract or another version of this one.
pub const CREATOR_PERMIT_DOMAIN: &str = "cleared.creator-permit/1";

/// A creator's off-chain authorisation for one delegate to publish one offer.
///
/// The creator signs the canonical bytes of [`CreatorPermitMessage`]. The
/// contract recomputes them and checks the signature against the creator's
/// current account keys, so rotating a key cancels every unused permit. The
/// digest of those exact bytes is then recorded, making the permit single-use:
/// submitting it a second time is refused rather than publishing another offer.
#[derive(Serial, Deserial, SchemaType, Debug, PartialEq, Eq)]
pub struct CreatorPermit {
    pub creator: AccountAddress,
    pub delegate: AccountAddress,
    pub permit_expiry: Timestamp,
    pub signatures: AccountSignatures,
}

#[derive(Serial, Deserial, SchemaType)]
pub struct CreateOfferWithPermitParam {
    pub terms: Terms,
    pub price: Amount,
    pub expiry: Timestamp,
    pub permit: CreatorPermit,
}

#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType, Reject)]
pub enum CreateOfferWithPermitError {
    MalformedParameter,
    ExpiryInPast,
    RunWindowInvalid,
    TermsDigestMismatch,
    ContractSender,
    IdExhausted,
    PermitExpired,
    PermitExpiryAfterOffer,
    PermitCreatorMismatch,
    PermitDelegateMismatch,
    PermitAccountMissing,
    PermitSignatureInvalid,
    PermitAlreadyUsed,
}

/// The exact bytes a creator signs. Every field a delegate could otherwise
/// change is inside: the contract address, the delegate, the terms digest and
/// the price, plus both expiries.
#[derive(Serial)]
struct CreatorPermitMessage {
    domain: String,
    contract: ContractAddress,
    creator: AccountAddress,
    delegate: AccountAddress,
    terms_digest: [u8; 32],
    price: Amount,
    offer_expiry: Timestamp,
    permit_expiry: Timestamp,
}

pub fn creator_permit_message(
    contract: ContractAddress,
    creator: AccountAddress,
    delegate: AccountAddress,
    terms_digest: [u8; 32],
    price: Amount,
    offer_expiry: Timestamp,
    permit_expiry: Timestamp,
) -> Vec<u8> {
    to_bytes(&CreatorPermitMessage {
        domain: CREATOR_PERMIT_DOMAIN.to_string(),
        contract,
        creator,
        delegate,
        terms_digest,
        price,
        offer_expiry,
        permit_expiry,
    })
}

fn push_offer(state: &mut State, terms: Terms, price: Amount, expiry: Timestamp) -> Option<OfferId> {
    let id = state.next_offer;
    state.next_offer = id.checked_add(1)?;
    let _ = state.offers.insert(id, Offer {
        terms,
        price,
        expiry,
        active: true,
        purchased_by: None,
    });
    Some(id)
}

/// Publish an offer with a creator's signed authorisation instead of the
/// creator's own transaction. The delegate can only publish the exact terms and
/// price the creator signed, and only before `permit_expiry`; payment still goes
/// to `terms.creator`, and no existing offer or grant is touched.
#[receive(contract = "cleared", name = "createOfferWithPermit", parameter = "CreateOfferWithPermitParam", error = "CreateOfferWithPermitError", mutable)]
fn create_offer_with_permit(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
) -> Result<(), CreateOfferWithPermitError> {
    let param: CreateOfferWithPermitParam = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| CreateOfferWithPermitError::MalformedParameter)?;
    let now = ctx.metadata().slot_time();
    if param.expiry <= now {
        return Err(CreateOfferWithPermitError::ExpiryInPast);
    }
    if !terms_well_formed(&param.terms) {
        return Err(CreateOfferWithPermitError::RunWindowInvalid);
    }
    let delegate = match ctx.sender() {
        Address::Account(a) => a,
        Address::Contract(_) => return Err(CreateOfferWithPermitError::ContractSender),
    };
    let permit = &param.permit;
    if permit.delegate != delegate {
        return Err(CreateOfferWithPermitError::PermitDelegateMismatch);
    }
    if permit.creator != param.terms.creator {
        return Err(CreateOfferWithPermitError::PermitCreatorMismatch);
    }
    if permit.permit_expiry <= now {
        return Err(CreateOfferWithPermitError::PermitExpired);
    }
    // A permit may not outlive the offer it authorises.
    if permit.permit_expiry > param.expiry {
        return Err(CreateOfferWithPermitError::PermitExpiryAfterOffer);
    }
    if !digest_matches(&param.terms) {
        return Err(CreateOfferWithPermitError::TermsDigestMismatch);
    }
    let message = creator_permit_message(
        ctx.self_address(),
        permit.creator,
        permit.delegate,
        param.terms.terms_digest,
        param.price,
        param.expiry,
        permit.permit_expiry,
    );
    // Concordium signMessage signs SHA-256(account || eight zero bytes ||
    // UTF-8 message). The wallet receives the canonical permit as lowercase hex.
    let mut wallet_message = Vec::with_capacity(40 + message.len() * 2);
    wallet_message.extend_from_slice(permit.creator.as_ref());
    wallet_message.extend_from_slice(&[0; 8]);
    const HEX_DIGITS: &[u8; 16] = b"0123456789abcdef";
    for &byte in &message {
        wallet_message.push(HEX_DIGITS[(byte >> 4) as usize]);
        wallet_message.push(HEX_DIGITS[(byte & 0x0f) as usize]);
    }
    let digest = ExternCryptoPrimitives.hash_sha2_256(&wallet_message);
    match host.check_account_signature(permit.creator, &permit.signatures, &digest.0) {
        Ok(true) => {}
        Ok(false) => return Err(CreateOfferWithPermitError::PermitSignatureInvalid),
        Err(CheckAccountSignatureError::MissingAccount) => {
            return Err(CreateOfferWithPermitError::PermitAccountMissing)
        }
        Err(CheckAccountSignatureError::MalformedData) => {
            return Err(CreateOfferWithPermitError::PermitSignatureInvalid)
        }
    }
    let permit_digest = ExternCryptoPrimitives.hash_sha2_256(&message).0;
    let state = host.state_mut();
    if state.consumed_permits.get(&permit_digest).is_some() {
        return Err(CreateOfferWithPermitError::PermitAlreadyUsed);
    }
    if push_offer(state, param.terms, param.price, param.expiry).is_none() {
        return Err(CreateOfferWithPermitError::IdExhausted);
    }
    // Record when this permit dies, not when it was spent: a pruner can then
    // delete an entry once `permit_expiry < slot_time` without recomputing the
    // signed bytes, and the presence check above is unaffected.
    let _ = state.consumed_permits.insert(permit_digest, permit.permit_expiry);
    Ok(())
}

// --- createMandate --------------------------------------------------------

#[derive(Serial, Deserial, SchemaType)]
pub struct CreateMandateParam {
    pub terms: Terms,
    pub agent: AccountAddress,
    pub redeem_by: Timestamp,
    #[cfg(feature = "buyer-authority")]
    pub buyer: BuyerAuthority,
}

#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType, Reject)]
pub enum CreateMandateError {
    MalformedParameter,
    RunWindowInvalid,
    StringTooLong,
    RedeemByInPast,
    RedeemByAfterRunEnd,
    ZeroAmount,
    DigestMismatch,
    ContractSender,
    #[cfg(feature = "buyer-authority")]
    BuyerAuthority(BuyerAuthorityError),
    #[cfg(feature = "buyer-authority")]
    DuplicatePurchase,
    IdExhausted,
}

#[receive(contract = "cleared", name = "createMandate", parameter = "CreateMandateParam", payable, error = "CreateMandateError", mutable)]
fn create_mandate(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    amount: Amount,
) -> Result<(), CreateMandateError> {
    let param: CreateMandateParam = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| CreateMandateError::MalformedParameter)?;
    let now = ctx.metadata().slot_time();
    if !terms_well_formed(&param.terms) {
        return Err(CreateMandateError::RunWindowInvalid);
    }
    if param.redeem_by <= now {
        return Err(CreateMandateError::RedeemByInPast);
    }
    // There is nothing left to buy once the licence window has closed.
    if param.redeem_by > param.terms.run_end {
        return Err(CreateMandateError::RedeemByAfterRunEnd);
    }
    if amount.micro_ccd() == 0 {
        return Err(CreateMandateError::ZeroAmount);
    }
    if !digest_matches(&param.terms) {
        return Err(CreateMandateError::DigestMismatch);
    }
    let principal = match ctx.sender() {
        Address::Account(a) => a,
        Address::Contract(_) => return Err(CreateMandateError::ContractSender),
    };
    #[cfg(feature = "buyer-authority")]
    let purchase = {
        let key = purchase_key(principal, &param.terms);
        if let Some(id) = host.state().purchase_mandates.get(&key) {
            let refunded = host.state().mandates.get(&id)
                .is_some_and(|mandate| mandate.refunded);
            if !refunded {
                return Err(CreateMandateError::DuplicatePurchase);
            }
        }
        let registry = host.state().registry;
        check_buyer_authority(host, &registry, principal, param.agent, param.buyer)
            .map_err(CreateMandateError::BuyerAuthority)?;
        key
    };
    let state = host.state_mut();
    let id = state.next_mandate;
    state.next_mandate = id.checked_add(1).ok_or(CreateMandateError::IdExhausted)?;
    let _ = state.mandates.insert(id, Mandate {
        principal,
        agent: param.agent,
        terms: param.terms,
        max_price: amount,
        redeem_by: param.redeem_by,
        redeemed_offer: None,
        refunded: false,
        #[cfg(feature = "buyer-authority")]
        buyer: param.buyer,
    });
    #[cfg(feature = "buyer-authority")]
    let _ = state.purchase_mandates.insert(purchase, id);
    Ok(())
}

// --- redeem ---------------------------------------------------------------

#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType, Reject)]
pub enum RedeemError {
    MalformedParameter,
    UnknownMandate,
    UnknownOffer,
    NotAgent,
    AlreadyRedeemed,
    MandateRefunded,
    MandateExpired,
    OfferExpired,
    OfferInactive,
    OfferAlreadySold,
    TermsMismatch,
    PriceAboveCap,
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
    #[cfg(feature = "buyer-authority")]
    BuyerAuthority(BuyerAuthorityError),
    GrantAlreadyExists,
}

impl From<PurchaseError> for RedeemError {
    fn from(e: PurchaseError) -> Self {
        match e {
            PurchaseError::UnknownOffer => RedeemError::UnknownOffer,
            PurchaseError::NotActive => RedeemError::OfferInactive,
            PurchaseError::Expired => RedeemError::OfferExpired,
            PurchaseError::AlreadyPurchased => RedeemError::OfferAlreadySold,
            PurchaseError::RegistryCallFailed => RedeemError::RegistryCallFailed,
            PurchaseError::AgentDecodeFailed => RedeemError::AgentDecodeFailed,
            PurchaseError::HostCallError => RedeemError::HostCallError,
            PurchaseError::CalleeRejected => RedeemError::CalleeRejected,
            PurchaseError::MissingEntrypoint => RedeemError::MissingEntrypoint,
            PurchaseError::NoResponse => RedeemError::NoResponse,
            PurchaseError::AgentNotActive => RedeemError::AgentNotActive,
            PurchaseError::OwnerMismatch => RedeemError::OwnerMismatch,
            PurchaseError::NonceMismatch => RedeemError::NonceMismatch,
            PurchaseError::ContractSender => RedeemError::ContractSender,
            PurchaseError::TransferFailed => RedeemError::TransferFailed,
            PurchaseError::WrongAmount => RedeemError::PriceAboveCap,
            PurchaseError::MalformedParameter => RedeemError::MalformedParameter,
        }
    }
}

#[receive(contract = "cleared", name = "redeem", parameter = "(u64, u64)", error = "RedeemError", mutable)]
fn redeem(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), RedeemError> {
    let (mandate_id, offer_id): (u64, u64) = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| RedeemError::MalformedParameter)?;
    let now = ctx.metadata().slot_time();
    let sender = match ctx.sender() {
        Address::Account(a) => a,
        Address::Contract(_) => return Err(RedeemError::ContractSender),
    };

    let mandate = host
        .state()
        .mandates
        .get(&mandate_id)
        .ok_or(RedeemError::UnknownMandate)?;
    if mandate.agent != sender {
        return Err(RedeemError::NotAgent);
    }
    if mandate.redeemed_offer.is_some() {
        return Err(RedeemError::AlreadyRedeemed);
    }
    if mandate.refunded {
        return Err(RedeemError::MandateRefunded);
    }
    if now >= mandate.redeem_by {
        return Err(RedeemError::MandateExpired);
    }

    let offer = host
        .state()
        .offers
        .get(&offer_id)
        .ok_or(RedeemError::UnknownOffer)?;
    if offer.purchased_by.is_some() || !offer.active {
        return Err(RedeemError::OfferAlreadySold);
    }
    if offer.expiry <= now {
        return Err(RedeemError::OfferExpired);
    }
    // Every field of the approved terms, including the document digest, must
    // match. Price is deliberately outside the term set; the cap governs it.
    if offer.terms != mandate.terms {
        return Err(RedeemError::TermsMismatch);
    }
    if offer.price.micro_ccd() > mandate.max_price.micro_ccd() {
        return Err(RedeemError::PriceAboveCap);
    }

    // The registry read is the gate: same execution as payment, no fallback.
    let registry = host.state().registry;
    #[cfg(feature = "buyer-authority")]
    check_buyer_authority(host, &registry, mandate.principal, sender, mandate.buyer)
        .map_err(RedeemError::BuyerAuthority)?;

    let agent = read_agent(host, &registry, offer.terms.agent_token_id)?;
    if agent.status != 0 {
        return Err(RedeemError::AgentNotActive);
    }
    if agent.owner != offer.terms.creator {
        return Err(RedeemError::OwnerMismatch);
    }
    let nonce = read_wallet_nonce(host, &registry, offer.terms.agent_token_id)?;
    if nonce != offer.terms.expected_wallet_nonce {
        return Err(RedeemError::NonceMismatch);
    }

    let paid = offer.price;
    let change = Amount::from_micro_ccd(mandate.max_price.micro_ccd() - paid.micro_ccd());

    let (principal, creator) = (mandate.principal, offer.terms.creator);
    let terms = &mandate.terms;
    let grant = Grant {
        offer_id,
        mandate_id,
        principal,
        agent: sender,
        creator,
        agent_token_id: terms.agent_token_id,
        expected_wallet_nonce: terms.expected_wallet_nonce,
        licensee: terms.licensee,
        asset_hash: terms.asset_hash,
        terms_digest: terms.terms_digest,
        channel: terms.channel.clone(),
        territory: terms.territory.clone(),
        run_start: terms.run_start,
        run_end: terms.run_end,
        paid,
        granted_at: now,
        #[cfg(feature = "buyer-authority")]
        buyer: mandate.buyer,
    };

    // Commit the keyed records before either transfer. A failure rolls the
    // whole execution back, including the offer and mandate updates.
    let state = host.state_mut();
    state.mandates.get_mut(&mandate_id).ok_or(RedeemError::UnknownMandate)?.redeemed_offer = Some(offer_id);
    {
        let mut offer = state.offers.get_mut(&offer_id).ok_or(RedeemError::UnknownOffer)?;
        offer.purchased_by = Some(sender);
        offer.active = false;
    }
    if state.grants.insert(offer_id, grant).is_some() {
        return Err(RedeemError::GrantAlreadyExists);
    }

    host.invoke_transfer(&creator, paid)
        .map_err(|_| RedeemError::TransferFailed)?;
    if change.micro_ccd() > 0 {
        host.invoke_transfer(&principal, change)
            .map_err(|_| RedeemError::TransferFailed)?;
    }
    Ok(())
}

// --- refund ---------------------------------------------------------------

#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType, Reject)]
pub enum RefundError {
    MalformedParameter,
    UnknownMandate,
    AlreadyRedeemed,
    AlreadyRefunded,
    NotYetRefundable,
    TransferFailed,
}

/// Anyone may push the refund, but the money can only go back to the principal,
/// and only at or after the unredeemed mandate's redemption deadline.
#[receive(contract = "cleared", name = "refund", parameter = "u64", error = "RefundError", mutable)]
fn refund(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), RefundError> {
    let mandate_id: u64 = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| RefundError::MalformedParameter)?;
    let now = ctx.metadata().slot_time();
    let mut mandate = host.state_mut().mandates.get_mut(&mandate_id).ok_or(RefundError::UnknownMandate)?;
    if mandate.redeemed_offer.is_some() {
        return Err(RefundError::AlreadyRedeemed);
    }
    if mandate.refunded {
        return Err(RefundError::AlreadyRefunded);
    }
    if now < mandate.redeem_by {
        return Err(RefundError::NotYetRefundable);
    }
    mandate.refunded = true;
    let (principal, amount) = (mandate.principal, mandate.max_price);
    drop(mandate);
    host.invoke_transfer(&principal, amount).map_err(|_| RefundError::TransferFailed)
}

#[cfg(feature = "buyer-authority")]
#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType, Reject)]
pub enum CancelError {
    MalformedParameter,
    UnknownMandate,
    NotPrincipal,
    AlreadyRedeemed,
    AlreadyRefunded,
    TransferFailed,
}

// A principal can close its unspent delegation immediately, including when
// the registry rotates or revokes the token before the deadline.
#[cfg(feature = "buyer-authority")]
#[receive(contract = "cleared", name = "cancel", parameter = "u64", error = "CancelError", mutable)]
fn cancel(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), CancelError> {
    let mandate_id: u64 = ctx.parameter_cursor().get().map_err(|_| CancelError::MalformedParameter)?;
    let mut mandate = host.state_mut().mandates.get_mut(&mandate_id).ok_or(CancelError::UnknownMandate)?;
    if !matches!(ctx.sender(), Address::Account(sender) if sender.is_alias(&mandate.principal)) {
        return Err(CancelError::NotPrincipal);
    }
    if mandate.redeemed_offer.is_some() {
        return Err(CancelError::AlreadyRedeemed);
    }
    if mandate.refunded {
        return Err(CancelError::AlreadyRefunded);
    }
    mandate.refunded = true;
    let (principal, amount) = (mandate.principal, mandate.max_price);
    drop(mandate);
    host.invoke_transfer(&principal, amount).map_err(|_| CancelError::TransferFailed)
}

// --- offer revocation -----------------------------------------------------

#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType, Reject)]
pub enum RevokeOfferError {
    UnknownOffer,
    OwnerMismatch,
    AlreadySold,
    ContractSender,
}

#[receive(contract = "cleared", name = "revokeOffer", parameter = "u64", error = "RevokeOfferError", mutable)]
fn revoke_offer(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), RevokeOfferError> {
    let offer_id: u64 = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| RevokeOfferError::UnknownOffer)?;
    let sender = match ctx.sender() {
        Address::Account(a) => a,
        Address::Contract(_) => return Err(RevokeOfferError::ContractSender),
    };
    let mut offer = host
        .state_mut()
        .offers
        .get_mut(&offer_id)
        .ok_or(RevokeOfferError::UnknownOffer)?;
    if offer.terms.creator != sender {
        return Err(RevokeOfferError::OwnerMismatch);
    }
    if offer.purchased_by.is_some() {
        return Err(RevokeOfferError::AlreadySold);
    }
    offer.active = false;
    Ok(())
}

// --- reads ----------------------------------------------------------------

#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType, Reject)]
pub enum ReadError {
    MalformedParameter,
    NotFound,
}

#[receive(contract = "cleared", name = "getGrant", parameter = "u64", return_value = "Grant", error = "ReadError")]
fn get_grant(ctx: &ReceiveContext, host: &Host<State>) -> Result<Grant, ReadError> {
    let offer_id: u64 = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| ReadError::MalformedParameter)?;
    host.state()
        .grants
        .get(&offer_id)
        .map(|grant| grant.clone())
        .ok_or(ReadError::NotFound)
}

#[receive(contract = "cleared", name = "getOffer", parameter = "u64", return_value = "Offer", error = "ReadError")]
fn get_offer(ctx: &ReceiveContext, host: &Host<State>) -> Result<Offer, ReadError> {
    let offer_id: u64 = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| ReadError::MalformedParameter)?;
    host.state()
        .offers
        .get(&offer_id)
        .map(|offer| offer.clone())
        .ok_or(ReadError::NotFound)
}

#[receive(contract = "cleared", name = "getMandate", parameter = "u64", return_value = "Mandate", error = "ReadError")]
fn get_mandate(ctx: &ReceiveContext, host: &Host<State>) -> Result<Mandate, ReadError> {
    let mandate_id: u64 = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| ReadError::MalformedParameter)?;
    host.state()
        .mandates
        .get(&mandate_id)
        .map(|mandate| mandate.clone())
        .ok_or(ReadError::NotFound)
}

/// Find the latest mandate for an exact scope without a transaction hash.
/// A returned ID can refer to refunded escrow until a replacement is funded.
#[cfg(feature = "buyer-authority")]
#[receive(contract = "cleared", name = "getMandateByPurchase", parameter = "(AccountAddress, Terms)", return_value = "Option<MandateId>", error = "ReadError")]
fn get_mandate_by_purchase(ctx: &ReceiveContext, host: &Host<State>) -> Result<Option<MandateId>, ReadError> {
    let (principal, terms): (AccountAddress, Terms) = ctx
        .parameter_cursor()
        .get()
        .map_err(|_| ReadError::MalformedParameter)?;
    if !terms_well_formed(&terms) {
        return Err(ReadError::MalformedParameter);
    }
    let key = purchase_key(principal, &terms);
    Ok(host.state().purchase_mandates.get(&key).map(|id| *id))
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

/// AgentTokenId wire form: 1 byte with value 8, then the id as a u64.
fn token_param(token_id: u64) -> Vec<u8> {
    let mut v = Vec::with_capacity(9);
    v.push(8u8);
    v.extend_from_slice(&token_id.to_le_bytes());
    v
}

fn invoke_call(
    host: &Host<State>,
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
    host: &Host<State>,
    registry: &ContractAddress,
    token_id: u64,
) -> Result<AgentFacts, PurchaseError> {
    let mut first = invoke_call(host, registry, "agentOf", token_param(token_id))?;
    let with_version: Result<AgentViewWire, _> = first.get();
    if let Ok(view) = with_version {
        if view.token_tag == 8 && view.token_id == token_id {
            return Ok(AgentFacts { owner: view.owner, status: view.status, wallet: view.agent_wallet });
        }
    }
    let mut second = invoke_call(host, registry, "agentOf", token_param(token_id))?;
    let plain: Result<AgentViewPlain, _> = second.get();
    match plain {
        Ok(view) if view.token_tag == 8 && view.token_id == token_id => {
            Ok(AgentFacts { owner: view.owner, status: view.status, wallet: view.agent_wallet })
        }
        _ => Err(PurchaseError::AgentDecodeFailed),
    }
}

#[cfg(feature = "buyer-authority")]
#[derive(Debug, PartialEq, Eq, Serial, Deserial, SchemaType)]
pub enum BuyerAuthorityError {
    RegistryReadFailed,
    Inactive,
    WrongOwner,
    WalletNotSet,
    WrongWallet,
    StaleNonce,
}

#[cfg(feature = "buyer-authority")]
fn check_buyer_authority(
    host: &Host<State>,
    registry: &ContractAddress,
    principal: AccountAddress,
    delegate: AccountAddress,
    pin: BuyerAuthority,
) -> Result<(), BuyerAuthorityError> {
    let agent = read_agent(host, registry, pin.token_id).map_err(|_| BuyerAuthorityError::RegistryReadFailed)?;
    if agent.status != 0 {
        return Err(BuyerAuthorityError::Inactive);
    }
    if !agent.owner.is_alias(&principal) {
        return Err(BuyerAuthorityError::WrongOwner);
    }

    // CIS-8004 agentOf returns the current optional wallet with the owner and status.
    let wallet = agent.wallet.ok_or(BuyerAuthorityError::WalletNotSet)?;
    if wallet != delegate {
        return Err(BuyerAuthorityError::WrongWallet);
    }

    let nonce = read_wallet_nonce(host, registry, pin.token_id).map_err(|_| BuyerAuthorityError::RegistryReadFailed)?;
    if nonce != pin.wallet_nonce {
        return Err(BuyerAuthorityError::StaleNonce);
    }
    Ok(())
}

fn read_wallet_nonce(
    host: &Host<State>,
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

// --- registry wire shapes -------------------------------------------------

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

/// The authority fields read from the registry's agent record.
pub struct AgentFacts {
    pub owner: AccountAddress,
    pub status: u8,
    pub wallet: Option<AccountAddress>,
}

/// Legacy error enum kept so the registry helpers keep one error vocabulary.
/// It no longer names an entrypoint of its own.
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
    MalformedParameter,
}
