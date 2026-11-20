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

use cleared_v2::{Grant, Mandate, Offer, Terms};
use concordium_std::{Deserial, Serial};
use concordium_smart_contract_testing::*;
use concordium_smart_contract_testing::{ContractInvokeError, ContractInvokeSuccess};
use sha2::{Digest, Sha256};

const CREATOR: AccountAddress = AccountAddress([1; 32]);
const AGENCY: AccountAddress = AccountAddress([2; 32]);
const AGENT: AccountAddress = AccountAddress([3; 32]);
const STRANGER: AccountAddress = AccountAddress([4; 32]);

const CLEARED_WASM: &str = "../build/cleared_v2.wasm.v1";
const REGISTRY_WASM: &str = "../build/mock_registry.wasm.v1";

const PRICE: u64 = 1_000_000; // 1 CCD in microCCD
const CAP: u64 = 1_500_000; // agency escrow, 1.5 CCD
const CHEAP_WRONG: u64 = 600_000; // cheaper, wrong territory
const TOKEN: u64 = 1;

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

    Fixture { chain, cleared, registry }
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
    let param = OwnedParameter::from_serial(&(t, agent, Timestamp::from_timestamp_millis(redeem_by))).unwrap();
    f.chain.contract_update(
        Signer::with_one_key(),
        AGENCY,
        Address::Account(AGENCY),
        Energy::from(50_000),
        UpdateContractPayload {
            address: f.cleared,
            receive_name: OwnedReceiveName::new_unchecked("cleared.createMandate".into()),
            message: param,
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

fn read<T: Deserial>(f: &mut Fixture, name: &str, param: impl Serial) -> T {
    let res = f
        .chain
        .contract_invoke(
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
        .expect("read succeeds");
    decode(&res.return_value)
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
    create_mandate(&mut f, terms("paid-social", "EU"), AGENT, REDEEM_BY, CAP).expect("second mandate");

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
    create_offer(&mut f, terms("paid-social", "EU"), PRICE).expect("offer 1");
    create_mandate(&mut f, terms("paid-social", "EU"), AGENT, REDEEM_BY, CAP).expect("mandate 0");
    create_mandate(&mut f, terms("paid-social", "EU"), AGENT, REDEEM_BY, CAP).expect("mandate 1");

    redeem(&mut f, AGENT, 0, 0).expect("redeem before rotation");
    let before: Grant = read(&mut f, "cleared.getGrant", 0u64);

    // Seller authority moves: the registry now says someone else owns the agent.
    set_agent(&mut f, TOKEN, STRANGER, 0, 1);

    let err = redeem(&mut f, AGENT, 1, 1).expect_err("new purchase after rotation");
    assert_eq!(reject_code(&err), 19, "OwnerMismatch");

    let after: Grant = read(&mut f, "cleared.getGrant", 0u64);
    assert_eq!(before, after, "a completed grant is a fixed record, not a live claim");
}
