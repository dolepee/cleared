//! Local chain tests for the v2 mandate flow: real cross-contract calls, no
//! network, no CCD.
//!
//! What this proves: a mandate's escrow is only spendable by its named agent, on
//! an offer whose terms reproduce the approved document digest, at or below the
//! cap, before the redemption deadline; that refunds and redemptions are
//! mutually exclusive; and that a completed grant still reads back unchanged
//! after the seller's registry authority rotates.
//!
//! What it does not prove: behaviour against Concordium's deployed registry.
//! Rotation is exercised against the fixture, which is why the writeup labels it
//! fixture evidence.

use cleared_v2::{Grant, Mandate, Offer, RedeemError, Terms};
#[cfg(feature = "buyer-authority")]
use cleared_v2::{BuyerAuthority, BuyerAuthorityError, CancelError, CreateMandateError};
use concordium_std::{Deserial, Serial};
use concordium_smart_contract_testing::*;
use concordium_smart_contract_testing::{ContractInvokeError, ContractInvokeSuccess};
use sha2::{Digest, Sha256};

const CREATOR: AccountAddress = AccountAddress([1; 32]);
const AGENCY: AccountAddress = AccountAddress([2; 32]);
const AGENT: AccountAddress = AccountAddress([3; 32]);
const STRANGER: AccountAddress = AccountAddress([4; 32]);

#[cfg(not(feature = "buyer-authority"))]
const CLEARED_WASM: &str = "../build/cleared_v2.wasm.v1";
#[cfg(feature = "buyer-authority")]
const CLEARED_WASM: &str = "../build/cleared_v3.wasm.v1";
const REGISTRY_WASM: &str = "../build/mock_registry.wasm.v1";

const PRICE: u64 = 1_000_000; // 1 CCD in microCCD
const CAP: u64 = 1_500_000; // agency escrow, 1.5 CCD
const CHEAP_WRONG: u64 = 600_000; // cheaper, wrong territory
const TOKEN: u64 = 1;
#[cfg(feature = "buyer-authority")]
const BUYER: BuyerAuthority = BuyerAuthority { token_id: 2, wallet_nonce: 7 };

const RUN_START: u64 = 1_000;
const RUN_END: u64 = 2_592_000_000; // 30 days
const REDEEM_BY: u64 = 1_000_000;

struct Fixture {
    chain: Chain,
    cleared: ContractAddress,
    registry: ContractAddress,
}

fn reject_code(err: &ContractInvokeError) -> u8 {
    let dbg = format!("{err:?}");
    let key = "data: [";
    let start = dbg.rfind(key).expect("reject data in error") + key.len();
    let end = start + dbg[start..].find(']').unwrap();
    dbg[start..end].trim().parse().unwrap()
}

/// The canonical `cleared.terms/1` bytes, mirrored from the contract.
fn terms_bytes(t: &Terms) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"CLEAREDTERMS1\n");
    out.push(1u8);
    out.extend_from_slice(t.creator.as_ref());
    out.extend_from_slice(&t.agent_token_id.to_le_bytes());
    out.extend_from_slice(&t.expected_wallet_nonce.to_le_bytes());
    out.extend_from_slice(&t.asset_hash);
    out.extend_from_slice(&t.licensee);
    out.extend_from_slice(&(t.channel.len() as u32).to_le_bytes());
    out.extend_from_slice(t.channel.as_bytes());
    out.extend_from_slice(&(t.territory.len() as u32).to_le_bytes());
    out.extend_from_slice(t.territory.as_bytes());
    out.extend_from_slice(&t.run_start.timestamp_millis().to_le_bytes());
    out.extend_from_slice(&t.run_end.timestamp_millis().to_le_bytes());
    out
}

fn digest_of(t: &Terms) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(terms_bytes(t));
    h.finalize().into()
}

fn terms(channel: &str, territory: &str) -> Terms {
    let mut t = Terms {
        creator: CREATOR,
        agent_token_id: TOKEN,
        expected_wallet_nonce: 1,
        asset_hash: [7u8; 32],
        licensee: [9u8; 32],
        channel: channel.to_string(),
        territory: territory.to_string(),
        run_start: Timestamp::from_timestamp_millis(RUN_START),
        run_end: Timestamp::from_timestamp_millis(RUN_END),
        terms_digest: [0u8; 32],
    };
    t.terms_digest = digest_of(&t);
    t
}

fn setup() -> Fixture {
    let mut chain = Chain::new();
    chain.create_account(Account::new(CREATOR, Amount::from_ccd(1000)));
    chain.create_account(Account::new(AGENCY, Amount::from_ccd(1000)));
    chain.create_account(Account::new(AGENT, Amount::from_ccd(1000)));
    chain.create_account(Account::new(STRANGER, Amount::from_ccd(1000)));

    let reg_mod = chain
        .module_deploy_v1(
            Signer::with_one_key(),
            CREATOR,
            module_load_v1(REGISTRY_WASM).expect("mock registry wasm"),
        )
        .expect("deploy registry");

    let registry = chain
        .contract_init(
            Signer::with_one_key(),
            CREATOR,
            Energy::from(50_000),
            InitContractPayload {
                mod_ref: reg_mod.module_reference,
                init_name: OwnedContractName::new_unchecked("init_mock_registry".into()),
                param: OwnedParameter::empty(),
                amount: Amount::zero(),
            },
        )
        .expect("init registry")
        .contract_address;

    let cleared_mod = chain
        .module_deploy_v1(
            Signer::with_one_key(),
            CREATOR,
            module_load_v1(CLEARED_WASM).expect("cleared wasm"),
        )
        .expect("deploy cleared");

    let cleared = chain
        .contract_init(
            Signer::with_one_key(),
            CREATOR,
            Energy::from(50_000),
            InitContractPayload {
                mod_ref: cleared_mod.module_reference,
                init_name: OwnedContractName::new_unchecked("init_cleared".into()),
                param: OwnedParameter::from_serial(&(registry, "CIS-8004".to_string())).unwrap(),
                amount: Amount::zero(),
            },
        )
        .expect("init cleared")
        .contract_address;

    let fixture = Fixture { chain, cleared, registry };
    #[cfg(feature = "buyer-authority")]
    let fixture = {
        let mut fixture = fixture;
        set_agent(&mut fixture, BUYER.token_id, AGENCY, 0, BUYER.wallet_nonce - 1);
        set_buyer_wallet(&mut fixture, Some(AGENT));
        fixture
    };
    fixture
}

fn set_agent(f: &mut Fixture, token_id: u64, owner: AccountAddress, status: u8, nonce: u64) {
    let param = OwnedParameter::from_serial(&(token_id, owner, status, nonce)).unwrap();
    f.chain
        .contract_update(
            Signer::with_one_key(),
            CREATOR,
            Address::Account(CREATOR),
            Energy::from(50_000),
            UpdateContractPayload {
                address: f.registry,
                receive_name: OwnedReceiveName::new_unchecked("mock_registry.setAgent".into()),
                message: param,
                amount: Amount::zero(),
            },
        )
        .expect("set agent");
}

#[cfg(feature = "buyer-authority")]
fn set_buyer_wallet(f: &mut Fixture, wallet: Option<AccountAddress>) {
    set_registered_wallet(f, AGENCY, BUYER.token_id, wallet);
}

#[cfg(feature = "buyer-authority")]
fn set_registered_wallet(f: &mut Fixture, owner: AccountAddress, token: u64, wallet: Option<AccountAddress>) {
    f.chain.contract_update(
        Signer::with_one_key(),
        owner,
        Address::Account(owner),
        Energy::from(50_000),
        UpdateContractPayload {
            address: f.registry,
            receive_name: OwnedReceiveName::new_unchecked("mock_registry.setAgentWallet".into()),
            message: OwnedParameter::from_serial(&(token, wallet)).unwrap(),
            amount: Amount::zero(),
        },
    ).expect("set buyer wallet");
}

fn create_offer(f: &mut Fixture, t: Terms, price: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let param = OwnedParameter::from_serial(&(t, Amount::from_micro_ccd(price), Timestamp::from_timestamp_millis(20_000_000_000_000))).unwrap();
    f.chain.contract_update(
        Signer::with_one_key(),
        CREATOR,
        Address::Account(CREATOR),
        Energy::from(50_000),
        UpdateContractPayload {
            address: f.cleared,
            receive_name: OwnedReceiveName::new_unchecked("cleared.createOffer".into()),
            message: param,
            amount: Amount::zero(),
        },
    )
}

fn create_mandate(
    f: &mut Fixture,
    t: Terms,
    agent: AccountAddress,
    redeem_by: u64,
    escrow: u64,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let param = cleared_v2::CreateMandateParam {
        terms: t,
        agent,
        redeem_by: Timestamp::from_timestamp_millis(redeem_by),
        #[cfg(feature = "buyer-authority")]
        buyer: BUYER,
    };
    submit_mandate(f, &param, escrow)
}

fn submit_mandate(
    f: &mut Fixture,
    param: &impl Serial,
    escrow: u64,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    submit_mandate_as(f, AGENCY, param, escrow)
}

fn submit_mandate_as(
    f: &mut Fixture,
    principal: AccountAddress,
    param: &impl Serial,
    escrow: u64,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    f.chain.contract_update(
        Signer::with_one_key(),
        principal,
        Address::Account(principal),
        Energy::from(50_000),
        UpdateContractPayload {
            address: f.cleared,
            receive_name: OwnedReceiveName::new_unchecked("cleared.createMandate".into()),
            message: OwnedParameter::from_serial(param).unwrap(),
            amount: Amount::from_micro_ccd(escrow),
        },
    )
}

fn redeem(f: &mut Fixture, who: AccountAddress, mandate_id: u64, offer_id: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    f.chain.contract_update(
        Signer::with_one_key(),
        who,
        Address::Account(who),
        Energy::from(100_000),
        UpdateContractPayload {
            address: f.cleared,
            receive_name: OwnedReceiveName::new_unchecked("cleared.redeem".into()),
            message: OwnedParameter::from_serial(&(mandate_id, offer_id)).unwrap(),
            amount: Amount::zero(),
        },
    )
}

fn refund(f: &mut Fixture, mandate_id: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    f.chain.contract_update(
        Signer::with_one_key(),
        STRANGER,
        Address::Account(STRANGER),
        Energy::from(50_000),
        UpdateContractPayload {
            address: f.cleared,
            receive_name: OwnedReceiveName::new_unchecked("cleared.refund".into()),
            message: OwnedParameter::from_serial(&mandate_id).unwrap(),
            amount: Amount::zero(),
        },
    )
}

fn decode<T: Deserial>(bytes: &[u8]) -> T {
    let mut cursor = concordium_std::Cursor::new(bytes);
    T::deserial(&mut cursor).expect("decodes")
}

fn read_raw(f: &mut Fixture, name: &str, param: impl Serial) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    f.chain.contract_invoke(
            STRANGER,
            Address::Account(STRANGER),
            Energy::from(50_000),
            UpdateContractPayload {
                address: f.cleared,
                receive_name: OwnedReceiveName::new_unchecked(name.into()),
                message: OwnedParameter::from_serial(&param).unwrap(),
                amount: Amount::zero(),
            },
    )
}

fn read<T: Deserial>(f: &mut Fixture, name: &str, param: impl Serial) -> T {
    decode(&read_raw(f, name, param).expect("read succeeds").return_value)
}

fn escrow(f: &Fixture) -> u64 {
    f.chain.contract_balance(f.cleared).expect("contract exists").micro_ccd()
}

/// Creator publishes the paid-social EU terms, and a cheaper offer for the wrong
/// territory. The mandate approves the EU terms only.
fn stage_eu_with_us_distractor(f: &mut Fixture) -> (u64, u64) {
    set_agent(f, TOKEN, CREATOR, 0, 1);
    create_offer(f, terms("paid-social", "EU"), PRICE).expect("EU offer");
    create_offer(f, terms("paid-social", "US"), CHEAP_WRONG).expect("US distractor");
    create_mandate(f, terms("paid-social", "EU"), AGENT, REDEEM_BY, CAP).expect("mandate");
    (0, 1)
}

#[test]
fn agent_redeems_matching_offer_and_creator_is_paid_once() {
    let mut f = setup();
    let (eu_offer, _us_offer) = stage_eu_with_us_distractor(&mut f);

    let creator_before = f.chain.account_balance_available(CREATOR).unwrap();
    let agency_before = f.chain.account_balance_available(AGENCY).unwrap();

    redeem(&mut f, AGENT, 0, eu_offer).expect("redeem succeeds");

    let creator_after = f.chain.account_balance_available(CREATOR).unwrap();
    let agency_after = f.chain.account_balance_available(AGENCY).unwrap();
    assert_eq!(creator_after, creator_before + Amount::from_micro_ccd(PRICE), "creator paid the offer price");
    assert_eq!(agency_after, agency_before + Amount::from_micro_ccd(CAP - PRICE), "unused escrow returns to the agency");
    assert_eq!(escrow(&f), 0, "no CCD left in the contract");

    let grant: Grant = read(&mut f, "cleared.getGrant", eu_offer);
    assert_eq!(grant.principal, AGENCY, "payer is the agency");
    assert_eq!(grant.agent, AGENT, "executor is the agent");
    assert_eq!(grant.creator, CREATOR);
    assert_eq!(grant.paid, Amount::from_micro_ccd(PRICE));
    assert_eq!(grant.agent_token_id, TOKEN, "seller token id travels with the grant");
    assert_eq!(grant.expected_wallet_nonce, 1, "pinned seller nonce travels with the grant");
    assert_eq!(grant.licensee, [9u8; 32]);
    assert_eq!(grant.terms_digest, terms("paid-social", "EU").terms_digest);
    assert_eq!(grant.territory, "EU");
    assert_eq!(grant.run_start, Timestamp::from_timestamp_millis(RUN_START));
    assert_eq!(grant.run_end, Timestamp::from_timestamp_millis(RUN_END));

    let mandate: Mandate = read(&mut f, "cleared.getMandate", 0u64);
    assert_eq!(mandate.redeemed_offer, Some(eu_offer));
    #[cfg(feature = "buyer-authority")]
    {
        assert_eq!(mandate.buyer, BUYER);
        assert_eq!(grant.buyer, BUYER);
    }
    let offer: Offer = read(&mut f, "cleared.getOffer", eu_offer);
    assert_eq!(offer.purchased_by, Some(AGENT));
}

#[test]
fn cheaper_wrong_channel_offer_is_refused_and_escrow_untouched() {
    let mut f = setup();
    let (_eu_offer, us_offer) = stage_eu_with_us_distractor(&mut f);

    let err = redeem(&mut f, AGENT, 0, us_offer).expect_err("wrong territory must fail");
    assert_eq!(reject_code(&err), 10, "TermsMismatch");
    assert_eq!(escrow(&f), CAP, "escrow untouched by a refused redemption");
}

#[test]
fn same_terms_above_cap_is_refused() {
    let mut f = setup();
    set_agent(&mut f, TOKEN, CREATOR, 0, 1);
    create_offer(&mut f, terms("paid-social", "EU"), CAP + 1).expect("expensive offer");
    create_mandate(&mut f, terms("paid-social", "EU"), AGENT, REDEEM_BY, CAP).expect("mandate");

    let err = redeem(&mut f, AGENT, 0, 0).expect_err("over cap must fail");
    assert_eq!(reject_code(&err), 11, "PriceAboveCap");
    assert_eq!(escrow(&f), CAP, "escrow untouched");
}

#[test]
fn mandate_redeems_once() {
    let mut f = setup();
    let (eu_offer, _) = stage_eu_with_us_distractor(&mut f);
    redeem(&mut f, AGENT, 0, eu_offer).expect("first redemption");

    let err = redeem(&mut f, AGENT, 0, eu_offer).expect_err("replay must fail");
    assert_eq!(reject_code(&err), 4, "AlreadyRedeemed");
}

#[test]
fn a_sold_offer_cannot_be_redeemed_by_a_second_mandate() {
    let mut f = setup();
    let (eu_offer, _) = stage_eu_with_us_distractor(&mut f);
    redeem(&mut f, AGENT, 0, eu_offer).expect("first redemption");
    #[cfg(not(feature = "buyer-authority"))]
    create_mandate(&mut f, terms("paid-social", "EU"), AGENT, REDEEM_BY, CAP).expect("second mandate");
    #[cfg(feature = "buyer-authority")]
    {
        // Another agency can independently fund the same scope, but the first
        // payment consumes that offer. It needs a separate available offer.
        let other = BuyerAuthority { token_id: 3, wallet_nonce: 1 };
        set_agent(&mut f, other.token_id, STRANGER, 0, 0);
        set_registered_wallet(&mut f, STRANGER, other.token_id, Some(AGENT));
        let param = cleared_v2::CreateMandateParam {
            terms: terms("paid-social", "EU"),
            agent: AGENT,
            redeem_by: Timestamp::from_timestamp_millis(REDEEM_BY),
            buyer: other,
        };
        submit_mandate_as(&mut f, STRANGER, &param, CAP).expect("second agency's mandate");
    }

    let err = redeem(&mut f, AGENT, 1, eu_offer).expect_err("offer already sold");
    assert_eq!(reject_code(&err), 9, "OfferAlreadySold");
}

#[test]
fn only_the_named_agent_may_redeem() {
    let mut f = setup();
    let (eu_offer, _) = stage_eu_with_us_distractor(&mut f);
    let err = redeem(&mut f, STRANGER, 0, eu_offer).expect_err("stranger cannot redeem");
    assert_eq!(reject_code(&err), 3, "NotAgent");
    assert_eq!(escrow(&f), CAP);
}

#[test]
fn refund_waits_for_the_deadline_and_pays_only_the_agency() {
    let mut f = setup();
    set_agent(&mut f, TOKEN, CREATOR, 0, 1);
    create_mandate(&mut f, terms("paid-social", "EU"), AGENT, REDEEM_BY, CAP).expect("mandate");

    let err = refund(&mut f, 0).expect_err("too early");
    assert_eq!(reject_code(&err), 4, "NotYetRefundable");

    f.chain.tick_block_time(Duration::from_millis(REDEEM_BY + 1)).unwrap();
    let agency_before = f.chain.account_balance_available(AGENCY).unwrap();
    let stranger_before = f.chain.account_balance_available(STRANGER).unwrap();

    refund(&mut f, 0).expect("refund after deadline");
    assert_eq!(f.chain.account_balance_available(AGENCY).unwrap(), agency_before + Amount::from_micro_ccd(CAP));
    // The caller pays the transaction fee and receives none of the escrow.
    let stranger_after = f.chain.account_balance_available(STRANGER).unwrap();
    assert!(stranger_after.micro_ccd() < stranger_before.micro_ccd(), "caller gains nothing, only pays the fee");
    assert!(stranger_before.micro_ccd() - stranger_after.micro_ccd() < 10_000, "no escrow reached the caller");
    assert_eq!(escrow(&f), 0);
}

#[test]
fn refunded_mandate_cannot_then_redeem() {
    let mut f = setup();
    set_agent(&mut f, TOKEN, CREATOR, 0, 1);
    create_offer(&mut f, terms("paid-social", "EU"), PRICE).expect("offer");
    create_mandate(&mut f, terms("paid-social", "EU"), AGENT, REDEEM_BY, CAP).expect("mandate");
    f.chain.tick_block_time(Duration::from_millis(REDEEM_BY + 1)).unwrap();
    refund(&mut f, 0).expect("refund");

    let err = redeem(&mut f, AGENT, 0, 0).expect_err("refunded mandate cannot redeem");
    assert_eq!(reject_code(&err), 5, "MandateRefunded");

    let err = refund(&mut f, 0).expect_err("refund twice");
    assert_eq!(reject_code(&err), 3, "AlreadyRefunded");
}

#[test]
fn redeemed_mandate_cannot_then_refund() {
    let mut f = setup();
    let (eu_offer, _) = stage_eu_with_us_distractor(&mut f);
    redeem(&mut f, AGENT, 0, eu_offer).expect("redeem");
    f.chain.tick_block_time(Duration::from_millis(REDEEM_BY + 1)).unwrap();
    let err = refund(&mut f, 0).expect_err("nothing left to refund");
    assert_eq!(reject_code(&err), 2, "AlreadyRedeemed");
}

#[test]
fn expired_mandate_cannot_redeem() {
    let mut f = setup();
    set_agent(&mut f, TOKEN, CREATOR, 0, 1);
    create_offer(&mut f, terms("paid-social", "EU"), PRICE).expect("offer");
    create_mandate(&mut f, terms("paid-social", "EU"), AGENT, REDEEM_BY, CAP).expect("mandate");
    f.chain.tick_block_time(Duration::from_millis(REDEEM_BY + 1)).unwrap();

    let err = redeem(&mut f, AGENT, 0, 0).expect_err("mandate expired");
    assert_eq!(reject_code(&err), 6, "MandateExpired");
}

#[test]
fn the_deadline_and_licence_end_allow_refund_but_not_redemption() {
    let mut f = setup();
    set_agent(&mut f, TOKEN, CREATOR, 0, 1);
    let agreed = terms("paid-social", "EU");
    create_offer(&mut f, agreed.clone(), PRICE).expect("offer remains active beyond the licence window");
    create_mandate(&mut f, agreed, AGENT, RUN_END, CAP).expect("mandate may expire at licence end");

    f.chain.tick_block_time(Duration::from_millis(RUN_END)).unwrap();
    let creator_before = f.chain.account_balance_available(CREATOR).unwrap();
    let agency_before = f.chain.account_balance_available(AGENCY).unwrap();
    let mandate_before: Mandate = read(&mut f, "cleared.getMandate", 0u64);
    let offer_before: Offer = read(&mut f, "cleared.getOffer", 0u64);

    let err = redeem(&mut f, AGENT, 0, 0).expect_err("redemption at the exact deadline is closed");
    assert_eq!(err.parse_return_value(), Ok(RedeemError::MandateExpired));
    assert_eq!(escrow(&f), CAP);
    assert_eq!(f.chain.account_balance_available(CREATOR).unwrap(), creator_before);
    assert_eq!(read::<Mandate>(&mut f, "cleared.getMandate", 0u64), mandate_before);
    assert_eq!(read::<Offer>(&mut f, "cleared.getOffer", 0u64), offer_before);
    assert_eq!(read_raw(&mut f, "cleared.getGrant", 0u64).unwrap_err().reject_code(), Some(-2));

    refund(&mut f, 0).expect("escrow is refundable at the exact deadline");
    assert_eq!(f.chain.account_balance_available(AGENCY).unwrap(), agency_before + Amount::from_micro_ccd(CAP));
    assert_eq!(f.chain.account_balance_available(CREATOR).unwrap(), creator_before);
    assert!(read::<Mandate>(&mut f, "cleared.getMandate", 0u64).refunded);
    assert_eq!(escrow(&f), 0);
}

#[test]
fn a_terms_digest_that_does_not_match_the_fields_is_refused() {
    let mut f = setup();
    set_agent(&mut f, TOKEN, CREATOR, 0, 1);
    let mut bad = terms("paid-social", "EU");
    bad.territory = "US".to_string(); // digest still covers "EU"
    let err = create_offer(&mut f, bad.clone(), PRICE).expect_err("offer digest mismatch");
    assert_eq!(reject_code(&err), 5, "TermsDigestMismatch");

    create_offer(&mut f, terms("paid-social", "EU"), PRICE).expect("good offer");
    let err = create_mandate(&mut f, bad, AGENT, REDEEM_BY, CAP).expect_err("mandate digest mismatch");
    assert_eq!(reject_code(&err), 6, "DigestMismatch");
}

#[test]
fn mandate_cannot_outlive_the_licence_window() {
    let mut f = setup();
    set_agent(&mut f, TOKEN, CREATOR, 0, 1);
    let err = create_mandate(&mut f, terms("paid-social", "EU"), AGENT, RUN_END + 1, CAP)
        .expect_err("redeem-by after run end");
    assert_eq!(reject_code(&err), 4, "RedeemByAfterRunEnd");
}

/// Fixture evidence, not chain evidence: the mock registry rotates the seller's
/// agent, and the point is that rotation blocks *new* purchases while a grant
/// that was written under the old authority still reads back unchanged.
#[test]
fn rotation_blocks_new_redemptions_and_leaves_completed_grants_intact() {
    let mut f = setup();
    set_agent(&mut f, TOKEN, CREATOR, 0, 1);
    create_offer(&mut f, terms("paid-social", "EU"), PRICE).expect("offer 0");
    create_offer(&mut f, terms("paid-social", "US"), PRICE).expect("offer 1");
    create_mandate(&mut f, terms("paid-social", "EU"), AGENT, REDEEM_BY, CAP).expect("mandate 0");
    create_mandate(&mut f, terms("paid-social", "US"), AGENT, REDEEM_BY, CAP).expect("mandate 1");

    redeem(&mut f, AGENT, 0, 0).expect("redeem before rotation");
    let before: Grant = read(&mut f, "cleared.getGrant", 0u64);

    // Seller authority moves: the registry now says someone else owns the agent.
    set_agent(&mut f, TOKEN, STRANGER, 0, 1);

    let err = redeem(&mut f, AGENT, 1, 1).expect_err("new purchase after rotation");
    assert_eq!(reject_code(&err), 19, "OwnerMismatch");

    let after: Grant = read(&mut f, "cleared.getGrant", 0u64);
    assert_eq!(before, after, "a completed grant is a fixed record, not a live claim");
}

#[cfg(feature = "buyer-authority")]
#[test]
fn creation_refuses_legacy_parameters_without_a_buyer_pin() {
    let mut f = setup();
    let legacy = (terms("paid-social", "EU"), AGENT, Timestamp::from_timestamp_millis(REDEEM_BY));
    let error = submit_mandate(&mut f, &legacy, CAP).expect_err("buyer pin is mandatory");
    assert_eq!(error.parse_return_value(), Ok(CreateMandateError::MalformedParameter));
    assert_eq!(escrow(&f), 0);
    assert_eq!(read_raw(&mut f, "cleared.getMandate", 0u64).unwrap_err().reject_code(), Some(-2));
}

#[cfg(feature = "buyer-authority")]
#[test]
fn a_campaign_purchase_has_one_funded_or_settled_mandate_per_agency() {
    let mut f = setup();
    set_agent(&mut f, TOKEN, CREATOR, 0, 1);
    let initial = terms("paid-social", "EU");
    let alias = AGENCY.get_alias(42).unwrap();
    let scope = (alias, initial.clone());
    assert_eq!(read::<Option<u64>>(&mut f, "cleared.getMandateByPurchase", scope.clone()), None);
    create_offer(&mut f, initial.clone(), PRICE).expect("first offer");
    create_offer(&mut f, initial.clone(), PRICE + 1).expect("another matching offer");
    create_mandate(&mut f, initial.clone(), AGENT, REDEEM_BY, CAP).expect("first authorization");
    assert_eq!(read::<Option<u64>>(&mut f, "cleared.getMandateByPurchase", scope.clone()), Some(0));

    let mut param = cleared_v2::CreateMandateParam {
        terms: initial,
        agent: AGENT,
        redeem_by: Timestamp::from_timestamp_millis(REDEEM_BY + 1),
        buyer: BUYER,
    };
    let duplicate = submit_mandate_as(&mut f, alias, &param, CAP + 1).expect_err("an alias and a higher cap do not authorize a second purchase");
    assert_eq!(duplicate.parse_return_value(), Ok(CreateMandateError::DuplicatePurchase));
    assert_eq!(duplicate.reject_code(), Some(-10));
    assert_eq!(escrow(&f), CAP);
    assert_eq!(read_raw(&mut f, "cleared.getMandate", 1u64).unwrap_err().reject_code(), Some(-2));

    redeem(&mut f, AGENT, 0, 0).expect("settle the only authorization");
    let now_paid = f.chain.account_balance_available(CREATOR).unwrap();
    param.terms.expected_wallet_nonce += 1;
    param.terms.terms_digest = digest_of(&param.terms);
    let duplicate = submit_mandate_as(&mut f, alias, &param, CAP + 1).expect_err("new seller pin does not reopen a paid purchase");
    assert_eq!(duplicate.parse_return_value(), Ok(CreateMandateError::DuplicatePurchase));
    assert_eq!(f.chain.account_balance_available(CREATOR).unwrap(), now_paid);
    assert!(read::<Offer>(&mut f, "cleared.getOffer", 1u64).active);
    assert_eq!(read::<Option<u64>>(&mut f, "cleared.getMandateByPurchase", scope), Some(0));
    assert_eq!(escrow(&f), 0);
}

#[cfg(feature = "buyer-authority")]
#[test]
fn refunded_campaign_authorization_can_be_replaced_by_the_same_agency() {
    for use_cancel in [true, false] {
        let mut f = setup();
        set_agent(&mut f, TOKEN, CREATOR, 0, 1);
        let scope = (AGENCY, terms("paid-social", "EU"));
        create_mandate(&mut f, scope.1.clone(), AGENT, REDEEM_BY, CAP).expect("first authorization");

        let alias = AGENCY.get_alias(42).unwrap();
        if use_cancel {
            cancel(&mut f, alias, 0).expect("another alias of the original agency may cancel");
        } else {
            f.chain.tick_block_time(Duration::from_millis(REDEEM_BY)).unwrap();
            refund(&mut f, 0).expect("deadline returns unspent escrow");
        }
        assert!(read::<Mandate>(&mut f, "cleared.getMandate", 0u64).refunded);
        assert_eq!(read::<Option<u64>>(&mut f, "cleared.getMandateByPurchase", scope.clone()), Some(0));
        assert_eq!(escrow(&f), 0);

        let replacement = cleared_v2::CreateMandateParam {
            terms: scope.1.clone(),
            agent: AGENT,
            redeem_by: Timestamp::from_timestamp_millis(REDEEM_BY + 1),
            buyer: BUYER,
        };
        submit_mandate_as(&mut f, alias, &replacement, CAP).expect("an agency alias may fund the replacement");
        assert_eq!(read::<Option<u64>>(&mut f, "cleared.getMandateByPurchase", scope), Some(1));
        assert!(read::<Mandate>(&mut f, "cleared.getMandate", 0u64).refunded);
        assert_eq!(escrow(&f), CAP);
    }
}

#[cfg(feature = "buyer-authority")]
#[test]
fn creation_requires_an_active_token_owned_by_the_funder_and_bound_to_the_delegate() {
    let mut f = setup();
    let cases = [
        (AGENCY, 1, Some(AGENT), BUYER.wallet_nonce, BuyerAuthorityError::Inactive),
        (STRANGER, 0, Some(AGENT), BUYER.wallet_nonce, BuyerAuthorityError::WrongOwner),
        (AGENCY, 0, None, BUYER.wallet_nonce, BuyerAuthorityError::WalletNotSet),
        (AGENCY, 0, Some(STRANGER), BUYER.wallet_nonce, BuyerAuthorityError::WrongWallet),
        (AGENCY, 0, Some(AGENT), BUYER.wallet_nonce + 1, BuyerAuthorityError::StaleNonce),
    ];
    for (owner, status, wallet, nonce, expected) in cases {
        set_buyer_wallet(&mut f, wallet);
        set_agent(&mut f, BUYER.token_id, owner, status, nonce);
        let error = create_mandate(&mut f, terms("paid-social", "EU"), AGENT, REDEEM_BY, CAP)
            .expect_err("wrong buyer authority must not reserve escrow");
        assert_eq!(error.parse_return_value(), Ok(CreateMandateError::BuyerAuthority(expected)));
        assert_eq!(escrow(&f), 0);
        assert_eq!(read_raw(&mut f, "cleared.getMandate", 0u64).unwrap_err().reject_code(), Some(-2));
    }

    let missing = cleared_v2::CreateMandateParam {
        terms: terms("paid-social", "EU"),
        agent: AGENT,
        redeem_by: Timestamp::from_timestamp_millis(REDEEM_BY),
        buyer: BuyerAuthority { token_id: 3, ..BUYER },
    };
    let error = submit_mandate(&mut f, &missing, CAP).expect_err("missing registry token");
    assert_eq!(error.parse_return_value(), Ok(CreateMandateError::BuyerAuthority(BuyerAuthorityError::RegistryReadFailed)));
    assert_eq!(escrow(&f), 0);
}

#[cfg(feature = "buyer-authority")]
#[test]
fn redeem_rechecks_changed_buyer_authority_before_state_writes_or_payment() {
    let mut f = setup();
    let (offer, _) = stage_eu_with_us_distractor(&mut f);
    let mandate_before: Mandate = read(&mut f, "cleared.getMandate", 0u64);
    let offer_before: Offer = read(&mut f, "cleared.getOffer", offer);
    let cases = [
        (AGENCY, 1, Some(AGENT), BUYER.wallet_nonce, BuyerAuthorityError::Inactive),
        (STRANGER, 0, Some(AGENT), BUYER.wallet_nonce, BuyerAuthorityError::WrongOwner),
        (AGENCY, 0, None, BUYER.wallet_nonce, BuyerAuthorityError::WalletNotSet),
        (AGENCY, 0, Some(STRANGER), BUYER.wallet_nonce, BuyerAuthorityError::WrongWallet),
        (AGENCY, 0, Some(AGENT), BUYER.wallet_nonce + 1, BuyerAuthorityError::StaleNonce),
    ];
    for (owner, status, wallet, nonce, expected) in cases {
        set_buyer_wallet(&mut f, wallet);
        set_agent(&mut f, BUYER.token_id, owner, status, nonce);
        let creator_before = f.chain.account_balance_available(CREATOR).unwrap();
        let error = redeem(&mut f, AGENT, 0, offer).expect_err("named delegate cannot use stale authority");
        assert_eq!(error.parse_return_value(), Ok(RedeemError::BuyerAuthority(expected)));
        assert_eq!(escrow(&f), CAP);
        assert_eq!(f.chain.account_balance_available(CREATOR).unwrap(), creator_before);
        assert_eq!(read::<Mandate>(&mut f, "cleared.getMandate", 0u64), mandate_before);
        assert_eq!(read::<Offer>(&mut f, "cleared.getOffer", offer), offer_before);
        assert_eq!(read_raw(&mut f, "cleared.getGrant", offer).unwrap_err().reject_code(), Some(-2));
    }
}

#[cfg(feature = "buyer-authority")]
#[test]
fn rotating_the_registered_buyer_away_and_back_keeps_the_old_mandate_stale() {
    let mut f = setup();
    let (offer, _) = stage_eu_with_us_distractor(&mut f);
    let creator_before = f.chain.account_balance_available(CREATOR).unwrap();
    let mandate_before: Mandate = read(&mut f, "cleared.getMandate", 0u64);
    let offer_before: Offer = read(&mut f, "cleared.getOffer", offer);

    set_buyer_wallet(&mut f, Some(STRANGER));
    let away = redeem(&mut f, AGENT, 0, offer).expect_err("rotated wallet cannot redeem");
    assert_eq!(away.parse_return_value(), Ok(RedeemError::BuyerAuthority(BuyerAuthorityError::WrongWallet)));

    set_buyer_wallet(&mut f, Some(AGENT));
    let restored = redeem(&mut f, AGENT, 0, offer).expect_err("restoring the wallet cannot revive the old mandate");
    assert_eq!(restored.parse_return_value(), Ok(RedeemError::BuyerAuthority(BuyerAuthorityError::StaleNonce)));
    assert_eq!(escrow(&f), CAP);
    assert_eq!(f.chain.account_balance_available(CREATOR).unwrap(), creator_before);
    assert_eq!(read::<Mandate>(&mut f, "cleared.getMandate", 0u64), mandate_before);
    assert_eq!(read::<Offer>(&mut f, "cleared.getOffer", offer), offer_before);
    assert_eq!(read_raw(&mut f, "cleared.getGrant", offer).unwrap_err().reject_code(), Some(-2));
}

#[cfg(feature = "buyer-authority")]
fn cancel(f: &mut Fixture, caller: AccountAddress, mandate: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    f.chain.contract_update(
        Signer::with_one_key(), caller, Address::Account(caller), Energy::from(50_000),
        UpdateContractPayload {
            address: f.cleared,
            receive_name: OwnedReceiveName::new_unchecked("cleared.cancel".into()),
            message: OwnedParameter::from_serial(&mandate).unwrap(),
            amount: Amount::zero(),
        },
    )
}

#[cfg(feature = "buyer-authority")]
#[test]
fn funding_and_redemption_check_the_buyer_wallet_without_a_separate_wallet_read() {
    fn registry_calls(result: &ContractInvokeSuccess, registry: ContractAddress) -> Vec<String> {
        result.effective_trace_elements().filter_map(|element| match element {
            ContractTraceElement::Updated { data } if data.address == registry => Some(data.receive_name.to_string()),
            _ => None,
        }).collect()
    }

    let mut f = setup();
    set_agent(&mut f, TOKEN, CREATOR, 0, 1);
    let terms = terms("paid-social", "EU");
    create_offer(&mut f, terms.clone(), PRICE).expect("publish offer");
    let funding = create_mandate(&mut f, terms, AGENT, REDEEM_BY, CAP).expect("fund mandate");
    let redemption = redeem(&mut f, AGENT, 0, 0).expect("redeem offer");
    let authority = ["mock_registry.agentOf", "mock_registry.getAgentWalletNonce"];
    assert_eq!(registry_calls(&funding, f.registry), authority);
    assert_eq!(registry_calls(&redemption, f.registry), [authority, authority].concat());
}

#[cfg(feature = "buyer-authority")]
#[test]
fn settlement_and_escrow_exit_energy_do_not_grow_with_history() {
    fn unique_terms(asset: u64) -> Terms {
        let mut t = terms("paid-social", "EU");
        t.asset_hash[..8].copy_from_slice(&asset.to_le_bytes());
        t.terms_digest = digest_of(&t);
        t
    }

    fn measure(prior_settlements: u64) -> [u64; 4] {
        let mut f = setup();
        set_agent(&mut f, TOKEN, CREATOR, 0, 1);
        for id in 0..prior_settlements {
            let t = unique_terms(id);
            create_offer(&mut f, t.clone(), PRICE).expect("publish historical offer");
            create_mandate(&mut f, t, AGENT, REDEEM_BY, CAP).expect("fund historical mandate");
            redeem(&mut f, AGENT, id, id).expect("settle historical offer");
        }

        let id = prior_settlements;
        let t = unique_terms(id);
        create_offer(&mut f, t.clone(), PRICE).expect("publish measured offer");
        let funding = create_mandate(&mut f, t, AGENT, REDEEM_BY, CAP).expect("fund measured mandate");
        create_mandate(&mut f, unique_terms(id + 1), AGENT, REDEEM_BY, CAP).expect("fund cancellation mandate");
        create_mandate(&mut f, unique_terms(id + 2), AGENT, REDEEM_BY, CAP).expect("fund refund mandate");
        let redemption = redeem(&mut f, AGENT, id, id).expect("settle measured offer");
        let cancellation = cancel(&mut f, AGENCY, id + 1).expect("cancel funded mandate");
        f.chain.tick_block_time(Duration::from_millis(REDEEM_BY + 1)).unwrap();
        let refund = refund(&mut f, id + 2).expect("refund expired mandate");

        [
            funding.energy_used.energy,
            redemption.energy_used.energy,
            cancellation.energy_used.energy,
            refund.energy_used.energy,
        ]
    }

    let fresh = measure(0);
    let populated = measure(64);
    for (action, (before, after)) in ["fund", "redeem", "cancel", "refund"]
        .into_iter()
        .zip(fresh.into_iter().zip(populated))
    {
        // Compare within this Wasm and harness so incidental toolchain costs
        // cannot turn a storage regression into a brittle absolute gas check.
        assert!(after <= before + 512, "{action} energy rose from {before} to {after}");
    }
}

#[cfg(feature = "buyer-authority")]
#[test]
fn principal_can_cancel_before_deadline_even_after_buyer_authority_changes() {
    let mut f = setup();
    let (offer, _) = stage_eu_with_us_distractor(&mut f);
    set_agent(&mut f, BUYER.token_id, STRANGER, 1, BUYER.wallet_nonce + 1);
    set_buyer_wallet(&mut f, None);
    for caller in [STRANGER, AGENT] {
        let error = cancel(&mut f, caller, 0).expect_err("only the funding principal can cancel");
        assert_eq!(error.parse_return_value(), Ok(CancelError::NotPrincipal));
        assert_eq!(escrow(&f), CAP);
    }

    let principal_before = f.chain.account_balance_available(AGENCY).unwrap();
    let cancellation = cancel(&mut f, AGENCY, 0).expect("principal recovers immediately");
    let principal_after = f.chain.account_balance_available(AGENCY).unwrap();
    assert_eq!(principal_after + cancellation.transaction_fee, principal_before + Amount::from_micro_ccd(CAP));
    assert_eq!(escrow(&f), 0);
    assert!(read::<Mandate>(&mut f, "cleared.getMandate", 0u64).refunded);
    assert!(read::<Offer>(&mut f, "cleared.getOffer", offer).active);
    assert_eq!(redeem(&mut f, AGENT, 0, offer).unwrap_err().parse_return_value(), Ok(RedeemError::MandateRefunded));
    assert_eq!(cancel(&mut f, AGENCY, 0).unwrap_err().parse_return_value(), Ok(CancelError::AlreadyRefunded));
    assert_eq!(refund(&mut f, 0).unwrap_err().reject_code(), Some(-4));
}

#[cfg(feature = "buyer-authority")]
#[test]
fn completed_grant_survives_buyer_rotation_and_cannot_be_cancelled() {
    let mut f = setup();
    let (offer, _) = stage_eu_with_us_distractor(&mut f);
    redeem(&mut f, AGENT, 0, offer).expect("settlement with valid buyer pin");
    let before: Grant = read(&mut f, "cleared.getGrant", offer);
    assert_eq!(before.buyer, BUYER);

    set_agent(&mut f, BUYER.token_id, STRANGER, 1, BUYER.wallet_nonce + 1);
    set_buyer_wallet(&mut f, None);
    let error = cancel(&mut f, AGENCY, 0).expect_err("a completed grant cannot be cancelled");
    assert_eq!(error.parse_return_value(), Ok(CancelError::AlreadyRedeemed));
    assert_eq!(read::<Grant>(&mut f, "cleared.getGrant", offer), before);
    assert_eq!(escrow(&f), 0);
}
