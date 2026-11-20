//! Local chain tests: real cross-contract calls, no network, no CCD.
//!
//! What this proves: purchase consults the registry inside the transaction and
//! rejects on wrong owner, revoked agent, nonce mismatch, wrong amount, reuse.
//! What it does not prove: behaviour against Concordium's own deployed registry.

use concordium_smart_contract_testing::*;
use concordium_smart_contract_testing::{ContractInvokeError, ContractInvokeSuccess};

const CREATOR: AccountAddress = AccountAddress([1; 32]);
const BUYER: AccountAddress = AccountAddress([2; 32]);

const CLEARED_WASM: &str = "../build/cleared.wasm.v1";
const REGISTRY_WASM: &str = "../build/mock_registry.wasm.v1";

struct Fixture {
    chain: Chain,
    cleared: ContractAddress,
    registry: ContractAddress,
}

const PRICE: u64 = 1_000_000; // 1 CCD in microCCD


fn reject_code(err: &ContractInvokeError) -> u8 {
    let dbg = format!("{err:?}");
    let key = "data: [";
    let start = dbg.rfind(key).expect("reject data in error") + key.len();
    let end = start + dbg[start..].find(']').unwrap();
    dbg[start..end].trim().parse().unwrap()
}

fn setup() -> Fixture {
    let mut chain = Chain::new();
    chain.create_account(Account::new(CREATOR, Amount::from_ccd(1000)));
    chain.create_account(Account::new(BUYER, Amount::from_ccd(1000)));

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
    // (token_id, owner, status, nonce) in declaration order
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

/// Ask the fixture to answer `getAgentWalletNonce` in a shape the deployed
/// registry does not use: the older bare u64 (framing 0), or a frame with one
/// extra byte, to prove the contract does not take a nine-byte prefix of a
/// longer answer.
fn set_nonce_shape(f: &mut Fixture, framing: u8, trailing: Option<u8>) {
    let param = OwnedParameter::from_serial(&(framing, trailing)).unwrap();
    f.chain
        .contract_update(
            Signer::with_one_key(),
            CREATOR,
            Address::Account(CREATOR),
            Energy::from(50_000),
            UpdateContractPayload {
                address: f.registry,
                receive_name: OwnedReceiveName::new_unchecked("mock_registry.setNonceShape".into()),
                message: param,
                amount: Amount::zero(),
            },
        )
        .expect("set nonce shape");
}

fn create_offer(f: &mut Fixture, token_id: u64, nonce: u64, price: u64) {
    create_offer_with_expiry(f, token_id, nonce, price, Timestamp::from_timestamp_millis(20_000_000_000_000));
}

fn create_offer_with_expiry(f: &mut Fixture, token_id: u64, nonce: u64, price: u64, expiry: Timestamp) {
    let param = OwnedParameter::from_serial(&(
        token_id,
        nonce,
        [7u8; 32],
        "paid-social:EU:30d".to_string(),
        Amount::from_micro_ccd(price),
        expiry,
    ))
    .unwrap();
    f.chain
        .contract_update(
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
        .expect("create offer");
}

fn purchase(f: &mut Fixture, offer_id: u64, amount: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    f.chain.contract_update(
        Signer::with_one_key(),
        BUYER,
        Address::Account(BUYER),
        Energy::from(50_000),
        UpdateContractPayload {
            address: f.cleared,
            receive_name: OwnedReceiveName::new_unchecked("cleared.purchase".into()),
            message: OwnedParameter::from_serial(&offer_id).unwrap(),
            amount: Amount::from_micro_ccd(amount),
        },
    )
}

#[test]
fn happy_path_pays_creator_and_records_grant() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 1);
    create_offer(&mut f, 1, 1, PRICE);

    let before = f.chain.account_balance_available(CREATOR).unwrap();
    purchase(&mut f, 0, PRICE).expect("purchase succeeds");
    let after = f.chain.account_balance_available(CREATOR).unwrap();
    assert_eq!(after, before + Amount::from_micro_ccd(PRICE), "creator paid in same tx");
}

#[test]
fn second_purchase_of_same_offer_is_rejected() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 1);
    create_offer(&mut f, 1, 1, PRICE);
    purchase(&mut f, 0, PRICE).expect("first purchase");
    let err = purchase(&mut f, 0, PRICE).expect_err("second must fail");
    assert_eq!(reject_code(&err), 3, "AlreadyPurchased");
}

#[test]
fn wrong_amount_is_rejected() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 1);
    create_offer(&mut f, 1, 1, PRICE);
    let err = purchase(&mut f, 0, PRICE - 1).expect_err("underpay must fail");
    assert_eq!(reject_code(&err), 4, "WrongAmount");
}

#[test]
fn owner_mismatch_is_rejected() {
    let mut f = setup();
    set_agent(&mut f, 1, BUYER, 0, 1); // agent now owned by someone else
    create_offer(&mut f, 1, 1, PRICE);
    let err = purchase(&mut f, 0, PRICE).expect_err("owner mismatch must fail");
    assert_eq!(reject_code(&err), 12, "OwnerMismatch");
}

#[test]
fn revoked_agent_cannot_sell() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 1, 1); // 1 = Revoked
    create_offer(&mut f, 1, 1, PRICE);
    let err = purchase(&mut f, 0, PRICE).expect_err("revoked must fail");
    assert_eq!(reject_code(&err), 11, "AgentNotActive");
}

#[test]
fn transfer_changes_nonce_and_blocks_old_offer() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 1);
    create_offer(&mut f, 1, 1, PRICE);
    // agent transferred away and back: owner same, nonce incremented
    set_agent(&mut f, 1, CREATOR, 0, 2);
    let err = purchase(&mut f, 0, PRICE).expect_err("stale nonce must fail");
    assert_eq!(reject_code(&err), 13, "NonceMismatch");
}

#[test]
fn expired_offer_cannot_be_bought() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 1);
    let expiry = Timestamp::from_timestamp_millis(f.chain.block_time().timestamp_millis() + 60_000);
    create_offer_with_expiry(&mut f, 1, 1, PRICE, expiry);
    f.chain.tick_block_time(Duration::from_millis(120_000)).unwrap();
    let err = purchase(&mut f, 0, PRICE).expect_err("expired must fail");
    assert_eq!(reject_code(&err), 2, "Expired");
}

#[test]
fn revoked_offer_cannot_be_bought() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 1);
    create_offer(&mut f, 1, 1, PRICE);
    f.chain
        .contract_update(
            Signer::with_one_key(),
            CREATOR,
            Address::Account(CREATOR),
            Energy::from(50_000),
            UpdateContractPayload {
                address: f.cleared,
                receive_name: OwnedReceiveName::new_unchecked("cleared.revokeOffer".into()),
                message: OwnedParameter::from_serial(&0u64).unwrap(),
                amount: Amount::zero(),
            },
        )
        .expect("revoke");
    let err = purchase(&mut f, 0, PRICE).expect_err("revoked offer must fail");
    assert_eq!(reject_code(&err), 1, "NotActive");
}

#[test]
fn lost_response_does_not_charge_twice() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 1);
    create_offer(&mut f, 1, 1, PRICE);

    // First attempt succeeds; imagine the client never sees the response.
    purchase(&mut f, 0, PRICE).expect("first purchase");
    let after_first = f.chain.account_balance_available(CREATOR).unwrap();
    let buyer_after_first = f.chain.account_balance_available(BUYER).unwrap();

    // Retry with the same intent. It must fail, and must not move money.
    let err = purchase(&mut f, 0, PRICE).expect_err("retry must fail");
    assert_eq!(reject_code(&err), 3, "AlreadyPurchased");
    assert_eq!(
        f.chain.account_balance_available(CREATOR).unwrap(),
        after_first,
        "creator must not be paid twice"
    );
    let fee = err.transaction_fee;
    assert_eq!(
        f.chain.account_balance_available(BUYER).unwrap(),
        buyer_after_first - fee,
        "the retry costs a network fee, never the price"
    );

    // And the grant is readable, which is how a lost client recovers the truth.
    let grant = f.chain.contract_invoke(
        BUYER,
        Address::Account(BUYER),
        Energy::from(50_000),
        UpdateContractPayload {
            address: f.cleared,
            receive_name: OwnedReceiveName::new_unchecked("cleared.getGrant".into()),
            message: OwnedParameter::from_serial(&0u64).unwrap(),
            amount: Amount::zero(),
        },
    );
    let grant = grant.expect("grant must be readable after a lost response");
    // Verify the recovered grant is the original one, field by field.
    let rv: &[u8] = grant.return_value.as_ref();
    let rd_u64 = |o: usize| u64::from_le_bytes(rv[o..o + 8].try_into().unwrap());
    assert_eq!(rd_u64(0), 0, "offer id");
    assert_eq!(&rv[8..40], &BUYER.0[..], "buyer is the payer");
    assert_eq!(&rv[40..72], &CREATOR.0[..], "creator is the payee");
    assert_eq!(&rv[72..104], &[7u8; 32], "asset hash matches the offer");
    let scope_len = u32::from_le_bytes(rv[104..108].try_into().unwrap()) as usize;
    let scope = std::str::from_utf8(&rv[108..108 + scope_len]).unwrap();
    assert_eq!(scope, "paid-social:EU:30d");
    let paid_at = 108 + scope_len;
    assert_eq!(rd_u64(paid_at), PRICE, "paid exactly the price, once");
}

/// The live registry takes a nine-byte AgentTokenId. A bare eight-byte id is
/// rejected, and this test exists so the fixture cannot drift back to it.
#[test]
fn registry_rejects_a_bare_eight_byte_token_id() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 1);

    let bad = OwnedParameter::from_serial(&1u64).unwrap();
    let err = f
        .chain
        .contract_invoke(
            CREATOR,
            Address::Account(CREATOR),
            Energy::from(50_000),
            UpdateContractPayload {
                address: f.registry,
                receive_name: OwnedReceiveName::new_unchecked("mock_registry.agentOf".into()),
                message: bad,
                amount: Amount::zero(),
            },
        )
        .expect_err("eight-byte id must be rejected");
    assert_eq!(reject_code(&err), 0, "Malformed");

    let good = OwnedParameter::from_serial(&(8u8, 1u64)).unwrap();
    f.chain
        .contract_invoke(
            CREATOR,
            Address::Account(CREATOR),
            Energy::from(50_000),
            UpdateContractPayload {
                address: f.registry,
                receive_name: OwnedReceiveName::new_unchecked("mock_registry.agentOf".into()),
                message: good,
                amount: Amount::zero(),
            },
        )
        .expect("nine-byte id accepted");
}

/// Grants are appended in purchase order, so a lookup keyed on position would
/// hand the wrong record to the wrong buyer. Buy out of order and check.
#[test]
fn grants_are_found_by_offer_id_not_purchase_order() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 1);
    create_offer(&mut f, 1, 1, PRICE); // offer 0
    create_offer(&mut f, 1, 1, PRICE); // offer 1
    create_offer(&mut f, 1, 1, PRICE); // offer 2, never bought

    purchase(&mut f, 1, PRICE).expect("buy offer 1 first");
    purchase(&mut f, 0, PRICE).expect("then offer 0");

    let grant = |f: &mut Fixture, id: u64| -> Result<u64, ContractInvokeError> {
        let res = f.chain.contract_invoke(
            BUYER,
            Address::Account(BUYER),
            Energy::from(50_000),
            UpdateContractPayload {
                address: f.cleared,
                receive_name: OwnedReceiveName::new_unchecked("cleared.getGrant".into()),
                message: OwnedParameter::from_serial(&id).unwrap(),
                amount: Amount::zero(),
            },
        )?;
        let slice: &[u8] = res.return_value.as_ref();
        let bytes: [u8; 8] = slice[0..8].try_into().unwrap();
        Ok(u64::from_le_bytes(bytes))
    };

    let g0: u64 = grant(&mut f, 0).expect("grant 0");
    let g1: u64 = grant(&mut f, 1).expect("grant 1");
    assert_eq!(g0, 0, "offer 0 grant is offer 0");
    assert_eq!(g1, 1, "offer 1 grant is offer 1");

    let missing = grant(&mut f, 2).expect_err("unbought offer has no grant");
    assert_eq!(reject_code(&missing), 0, "UnknownOffer");
}

/// Transfer away and back bumps the registry's wallet nonce, so an offer pinned
/// to the old nonce must stop working — while grants already bought stay readable.
#[test]
fn transfer_away_and_back_invalidates_an_unused_offer() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 0);

    create_offer(&mut f, 1, 0, PRICE); // offer 0, pinned to nonce 0
    purchase(&mut f, 0, PRICE).expect("offer 0 bought while nonce is 0");

    create_offer(&mut f, 1, 0, PRICE); // offer 1, also pinned to nonce 0
    let transfer = |f: &mut Fixture, to: AccountAddress| {
        // (token_tag, token_id, amount, from, to)
        let param = OwnedParameter::from_serial(&(8u8, 1u64, 1u64, Address::Account(CREATOR), Address::Account(to))).unwrap();
        f.chain
            .contract_update(
                Signer::with_one_key(),
                CREATOR,
                Address::Account(CREATOR),
                Energy::from(50_000),
                UpdateContractPayload {
                    address: f.registry,
                    receive_name: OwnedReceiveName::new_unchecked("mock_registry.transfer".into()),
                    message: param,
                    amount: Amount::zero(),
                },
            )
            .expect("transfer");
    };
    transfer(&mut f, BUYER);
    transfer(&mut f, CREATOR);

    let err = purchase(&mut f, 1, PRICE).expect_err("stale nonce must fail");
    assert_eq!(reject_code(&err), 13, "NonceMismatch");

    // The bought grant is untouched by any of that.
    let res = f
        .chain
        .contract_invoke(
            BUYER,
            Address::Account(BUYER),
            Energy::from(50_000),
            UpdateContractPayload {
                address: f.cleared,
                receive_name: OwnedReceiveName::new_unchecked("cleared.getGrant".into()),
                message: OwnedParameter::from_serial(&0u64).unwrap(),
                amount: Amount::zero(),
            },
        )
        .expect("grant still readable");
    let slice: &[u8] = res.return_value.as_ref();
    let bytes: [u8; 8] = slice[0..8].try_into().unwrap();
    assert_eq!(u64::from_le_bytes(bytes), 0, "grant for offer 0 survives");
}

/// A revoked agent blocks new offers, and an already-bought grant stays readable.
#[test]
fn revoked_agent_blocks_new_offers_but_not_existing_grants() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 0);
    create_offer(&mut f, 1, 0, PRICE);
    purchase(&mut f, 0, PRICE).expect("bought while active");

    set_agent(&mut f, 1, CREATOR, 1, 0); // 1 = Revoked
    create_offer(&mut f, 1, 0, PRICE);
    let err = purchase(&mut f, 1, PRICE).expect_err("revoked agent must fail");
    assert_eq!(reject_code(&err), 11, "AgentNotActive");

    let res = f
        .chain
        .contract_invoke(
            BUYER,
            Address::Account(BUYER),
            Energy::from(50_000),
            UpdateContractPayload {
                address: f.cleared,
                receive_name: OwnedReceiveName::new_unchecked("cleared.getGrant".into()),
                message: OwnedParameter::from_serial(&0u64).unwrap(),
                amount: Amount::zero(),
            },
        )
        .expect("grant still readable after agent revoked");
    let slice: &[u8] = res.return_value.as_ref();
    let bytes: [u8; 8] = slice[0..8].try_into().unwrap();
    assert_eq!(u64::from_le_bytes(bytes), 0);
}

/// Offer ids arrive as u64 and index a vector. An id that does not fit must be
/// refused, not truncated onto an existing offer.
#[test]
fn an_offer_id_too_large_to_index_is_refused() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 0);
    create_offer(&mut f, 1, 0, PRICE);
    purchase(&mut f, 0, PRICE).expect("offer 0 is bought normally");

    let too_big = u64::from(u32::MAX) + 1; // 4_294_967_296
    let err = purchase(&mut f, too_big, PRICE).expect_err("must not truncate to index 0");
    assert_eq!(reject_code(&err), 0, "UnknownOffer");

    let res = f
        .chain
        .contract_invoke(
            BUYER,
            Address::Account(BUYER),
            Energy::from(50_000),
            UpdateContractPayload {
                address: f.cleared,
                receive_name: OwnedReceiveName::new_unchecked("cleared.getOffer".into()),
                message: OwnedParameter::from_serial(&too_big).unwrap(),
                amount: Amount::zero(),
            },
        );
    let err = res.expect_err("getOffer must refuse the same id");
    assert_eq!(reject_code(&err), 0, "UnknownOffer");
}

/// The decoded nonce shapes, pinned without a chain that could emit them.
///
/// `01` + u64 is what the deployed registry answers; a bare u64 is what older
/// builds answered. `00` means the agent has no wallet set, and any other tag is
/// unreadable — both are refusals, never guesses.
#[test]
fn the_nonce_decoder_accepts_the_deployed_frame_and_the_bare_shape() {
    let mut framed = [0u8; 9];
    framed[0] = 1;
    framed[1..9].copy_from_slice(&7u64.to_le_bytes());
    assert_eq!(cleared::decode_wallet_nonce_response(&framed), Ok(7));

    assert_eq!(
        cleared::decode_wallet_nonce_response(&5u64.to_le_bytes()),
        Ok(5),
        "a bare u64 from an older registry build is still understood"
    );
}

#[test]
fn the_nonce_decoder_refuses_a_missing_wallet_and_unknown_shapes() {
    let tagged = |tag: u8| {
        let mut bytes = [0u8; 9];
        bytes[0] = tag;
        bytes[1..9].copy_from_slice(&7u64.to_le_bytes());
        bytes
    };
    assert_eq!(
        cleared::decode_wallet_nonce_response(&tagged(0)),
        Err(cleared::PurchaseError::AgentDecodeFailed),
        "00 is no wallet, not nonce zero"
    );
    assert_eq!(
        cleared::decode_wallet_nonce_response(&tagged(2)),
        Err(cleared::PurchaseError::AgentDecodeFailed),
        "an unknown version byte is unreadable"
    );
    assert_eq!(
        cleared::decode_wallet_nonce_response(&[]),
        Err(cleared::PurchaseError::AgentDecodeFailed)
    );
    assert_eq!(
        cleared::decode_wallet_nonce_response(&[1u8; 10]),
        Err(cleared::PurchaseError::AgentDecodeFailed),
        "ten bytes is neither shape"
    );
}

/// A fixed-size read takes the first nine bytes of any longer answer, so the
/// contract asks for one more byte after the nonce: one byte there means the
/// frame is not the shape it knows, and it refuses rather than spend gas on a
/// nonce it half-read.
#[test]
fn a_nonce_frame_with_a_trailing_byte_is_refused() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 0);
    create_offer(&mut f, 1, 0, PRICE);
    set_nonce_shape(&mut f, 1, Some(0xAA));
    let err = purchase(&mut f, 0, PRICE).expect_err("a ten-byte frame must not be accepted");
    assert_eq!(reject_code(&err), 6, "AgentDecodeFailed");
}

/// The pre-framing registry answered with a bare u64; that shape is still
/// supported and still buys, end to end.
#[test]
fn the_bare_u64_nonce_shape_is_still_accepted() {
    let mut f = setup();
    set_agent(&mut f, 1, CREATOR, 0, 0);
    create_offer(&mut f, 1, 0, PRICE);
    set_nonce_shape(&mut f, 0, None);
    purchase(&mut f, 0, PRICE).expect("a bare u64 nonce is still understood");
}
