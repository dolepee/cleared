//! Creator-permit tests for `createOfferWithPermit`.
//!
//! What this proves: a delegate can publish exactly the offer a creator signed,
//! at exactly the signed price, before the signed permit expiry; the same
//! permit cannot be spent twice; and nothing else can be published under the
//! creator's name. The creator's own `createOffer` still behaves as before.
//!
//! Signatures are produced with an ephemeral ed25519 key generated when the
//! fixture is built and registered on the creator account, so the contract's
//! `check_account_signature` call is exercised for real rather than mocked. No
//! seed or key material is committed: each run signs with a fresh key.
//!
//! What this does not prove: behaviour against a real chain's account keys. The
//! account-key registration happens through the test harness.

use std::collections::BTreeMap;

use cleared_v2::{
    creator_permit_message, CreateOfferError, CreateOfferParam, CreateOfferWithPermitError,
    CreateOfferWithPermitParam, CreatorPermit, Offer, Terms,
};
use concordium_smart_contract_testing::{
    module_load_v1, Account, AccountAccessStructure, AccountBalance, AccountThreshold, Address, Chain,
    ChainBuilder, ContractAddress, ContractInvokeError, ContractInvokeSuccess, CredentialIndex,
    CredentialPublicKeys, Energy, InitContractPayload, KeyIndex, OwnedContractName, OwnedParameter,
    OwnedReceiveName, SignatureThreshold, Signer, Timestamp, UpdateContractPayload, VerifyKey,
};
use concordium_std::{
    AccountAddress, AccountSignatures, Amount, CredentialSignatures, Signature, SignatureEd25519,
};
use ed25519_dalek::{Signer as _, SigningKey};
use sha2::{Digest, Sha256};

const CREATOR: AccountAddress = AccountAddress([1; 32]);
const DELEGATE: AccountAddress = AccountAddress([2; 32]);
const STRANGER: AccountAddress = AccountAddress([3; 32]);

const CLEARED_WASM: &str = "../build/cleared_v2.wasm.v1";
const REGISTRY_WASM: &str = "../build/mock_registry.wasm.v1";

const PRICE: u64 = 1_000_000;
const RUN_START: u64 = 1_000;
const RUN_END: u64 = 2_592_000_000;
const OFFER_EXPIRY: u64 = 1_000_000_000;
const PERMIT_EXPIRY: u64 = 900_000_000;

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

fn terms() -> Terms {
    let mut terms = Terms {
        creator: CREATOR,
        agent_token_id: 1,
        expected_wallet_nonce: 1,
        asset_hash: [7u8; 32],
        licensee: [9u8; 32],
        channel: "paid-social".to_string(),
        territory: "EU".to_string(),
        run_start: Timestamp::from_timestamp_millis(RUN_START),
        run_end: Timestamp::from_timestamp_millis(RUN_END),
        terms_digest: [0u8; 32],
    };
    let mut hasher = Sha256::new();
    hasher.update(terms_bytes(&terms));
    terms.terms_digest = hasher.finalize().into();
    terms
}

struct Fixture {
    chain: Chain,
    contract: ContractAddress,
    creator_key: SigningKey,
}

/// Build a chain at `block_time_ms` with the creator account holding one
/// ephemeral ed25519 key, plus the cleared and mock-registry instances.
fn setup_at(block_time_ms: u64) -> Fixture {
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&rand::random::<[u8; 32]>());
    let creator_key = SigningKey::from_bytes(&seed);
    let public = creator_key.verifying_key();

    let creator_keys = AccountAccessStructure {
        threshold: AccountThreshold::try_from(1u8).unwrap(),
        keys: BTreeMap::from([(
            CredentialIndex { index: 0 },
            CredentialPublicKeys {
                keys: BTreeMap::from([(KeyIndex(0), VerifyKey::Ed25519VerifyKey(public))]),
                threshold: SignatureThreshold::try_from(1u8).unwrap(),
            },
        )]),
    };

    let mut chain = ChainBuilder::new()
        .block_time(Timestamp::from_timestamp_millis(block_time_ms))
        .build()
        .expect("chain builds");
    chain.create_account(Account::new_with_keys(
        CREATOR,
        AccountBalance::new(Amount::from_ccd(1000), Amount::zero(), Amount::zero()).unwrap(),
        creator_keys,
    ));
    chain.create_account(Account::new(DELEGATE, Amount::from_ccd(1000)));
    chain.create_account(Account::new(STRANGER, Amount::from_ccd(1000)));

    let registry_module = chain
        .module_deploy_v1(
            Signer::with_one_key(),
            CREATOR,
            module_load_v1(REGISTRY_WASM).expect("mock registry wasm"),
        )
        .expect("registry deploys");
    let registry = chain
        .contract_init(
            Signer::with_one_key(),
            CREATOR,
            Energy::from(50_000),
            InitContractPayload {
                amount: Amount::zero(),
                mod_ref: registry_module.module_reference,
                init_name: OwnedContractName::new_unchecked("init_mock_registry".to_string()),
                param: OwnedParameter::empty(),
            },
        )
        .expect("registry initialises")
        .contract_address;

    let cleared_module = chain
        .module_deploy_v1(
            Signer::with_one_key(),
            CREATOR,
            module_load_v1(CLEARED_WASM).expect("cleared wasm"),
        )
        .expect("cleared deploys");
    let contract = chain
        .contract_init(
            Signer::with_one_key(),
            CREATOR,
            Energy::from(50_000),
            InitContractPayload {
                amount: Amount::zero(),
                mod_ref: cleared_module.module_reference,
                init_name: OwnedContractName::new_unchecked("init_cleared".to_string()),
                // The v2 init parameter is (registry, registry contract name).
                param: OwnedParameter::from_serial(&(registry, "CIS-8004".to_string()))
                    .expect("init parameter"),
            },
        )
        .expect("cleared initialises")
        .contract_address;

    Fixture { chain, contract, creator_key }
}

fn setup() -> Fixture {
    setup_at(0)
}

/// Wrap one ed25519 signature as an account signature map for credential 0,
/// key 0.
fn account_signatures(secret: &SigningKey, message: &[u8]) -> AccountSignatures {
    let signature = secret.sign(message).to_bytes();
    AccountSignatures {
        sigs: BTreeMap::from([(
            0u8,
            CredentialSignatures {
                sigs: BTreeMap::from([(0u8, Signature::Ed25519(SignatureEd25519(signature)))]),
            },
        )]),
    }
}

fn permit_for(
    fixture: &Fixture,
    terms: &Terms,
    price: u64,
    expiry: u64,
    permit_expiry: u64,
    delegate: AccountAddress,
    signer: &SigningKey,
) -> CreatorPermit {
    let message = creator_permit_message(
        fixture.contract,
        terms.creator,
        delegate,
        terms.terms_digest,
        Amount::from_micro_ccd(price),
        Timestamp::from_timestamp_millis(expiry),
        Timestamp::from_timestamp_millis(permit_expiry),
    );
    let mut wallet_digest = Sha256::new();
    wallet_digest.update(terms.creator.0);
    wallet_digest.update([0u8; 8]);
    for byte in &message {
        wallet_digest.update(format!("{byte:02x}").as_bytes());
    }
    CreatorPermit {
        creator: terms.creator,
        delegate,
        permit_expiry: Timestamp::from_timestamp_millis(permit_expiry),
        signatures: account_signatures(signer, &wallet_digest.finalize()),
    }
}

fn permit(
    fixture: &Fixture,
    terms: &Terms,
    price: u64,
    expiry: u64,
    permit_expiry: u64,
    signer: &SigningKey,
) -> CreatorPermit {
    permit_for(fixture, terms, price, expiry, permit_expiry, DELEGATE, signer)
}

fn publish_with_permit(
    fixture: &mut Fixture,
    sender: AccountAddress,
    param: &CreateOfferWithPermitParam,
) -> Result<ContractInvokeSuccess, CreateOfferWithPermitError> {
    let result = fixture.chain.contract_update(
        Signer::with_one_key(),
        sender,
        Address::Account(sender),
        Energy::from(50_000),
        UpdateContractPayload {
            amount: Amount::zero(),
            address: fixture.contract,
            receive_name: OwnedReceiveName::new_unchecked("cleared.createOfferWithPermit".to_string()),
            message: OwnedParameter::from_serial(param).expect("parameter"),
        },
    );
    result.map_err(|err: ContractInvokeError| {
        err.parse_return_value::<CreateOfferWithPermitError>()
            .expect("a typed rejection")
    })
}

fn read_offer(fixture: &Fixture, id: u64) -> Option<Offer> {
    let result = fixture.chain.contract_invoke(
        CREATOR,
        Address::Account(CREATOR),
        Energy::from(10_000),
        UpdateContractPayload {
            amount: Amount::zero(),
            address: fixture.contract,
            receive_name: OwnedReceiveName::new_unchecked("cleared.getOffer".to_string()),
            message: OwnedParameter::from_serial(&id).expect("parameter"),
        },
    );
    result.ok().and_then(|success| success.parse_return_value::<Offer>().ok())
}

fn param(fixture: &Fixture, price: u64, expiry: u64, permit_expiry: u64) -> CreateOfferWithPermitParam {
    let terms = terms();
    let permit = permit(fixture, &terms, price, expiry, permit_expiry, &fixture.creator_key.clone());
    CreateOfferWithPermitParam {
        terms,
        price: Amount::from_micro_ccd(price),
        expiry: Timestamp::from_timestamp_millis(expiry),
        permit,
    }
}

#[test]
fn a_creator_signed_permit_publishes_the_signed_offer() {
    let mut fixture = setup();
    let expected_terms = terms();
    let param = param(&fixture, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY);

    publish_with_permit(&mut fixture, DELEGATE, &param).expect("the permit is valid");

    let offer = read_offer(&fixture, 0).expect("offer 0 exists");
    assert_eq!(
        offer,
        Offer {
            terms: expected_terms,
            price: Amount::from_micro_ccd(PRICE),
            expiry: Timestamp::from_timestamp_millis(OFFER_EXPIRY),
            active: true,
            purchased_by: None,
        }
    );
}

#[test]
fn the_same_permit_cannot_publish_a_second_offer() {
    let mut fixture = setup();
    let param = param(&fixture, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY);

    publish_with_permit(&mut fixture, DELEGATE, &param).expect("first publication");
    let error = publish_with_permit(&mut fixture, DELEGATE, &param).expect_err("replayed permit");

    assert_eq!(error, CreateOfferWithPermitError::PermitAlreadyUsed);
    assert!(read_offer(&fixture, 1).is_none(), "no second offer was written");
    assert_eq!(read_offer(&fixture, 0).expect("offer 0 still there").terms, param.terms);
}

#[test]
fn a_second_permit_for_the_same_terms_still_works() {
    let mut fixture = setup();
    let first = param(&fixture, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY);
    publish_with_permit(&mut fixture, DELEGATE, &first).expect("first permit");

    // Different permit expiry, so different signed bytes, so a different permit.
    let second = param(&fixture, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY - 1_000);
    publish_with_permit(&mut fixture, DELEGATE, &second).expect("a separately signed permit");

    assert!(read_offer(&fixture, 1).is_some(), "the second permit published offer 1");
}

#[test]
fn a_permit_signed_by_another_key_is_refused() {
    let mut fixture = setup();
    let terms = terms();
    let other = SigningKey::from_bytes(&rand::random::<[u8; 32]>());
    let permit = permit(&fixture, &terms, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY, &other);
    let param = CreateOfferWithPermitParam {
        terms,
        price: Amount::from_micro_ccd(PRICE),
        expiry: Timestamp::from_timestamp_millis(OFFER_EXPIRY),
        permit,
    };

    let error = publish_with_permit(&mut fixture, DELEGATE, &param).expect_err("foreign signature");
    assert_eq!(error, CreateOfferWithPermitError::PermitSignatureInvalid);
}

#[test]
fn a_price_below_the_signed_price_is_refused() {
    let mut fixture = setup();
    let terms = terms();
    let permit = permit(&fixture, &terms, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY, &fixture.creator_key.clone());
    let param = CreateOfferWithPermitParam {
        terms,
        price: Amount::from_micro_ccd(PRICE / 2),
        expiry: Timestamp::from_timestamp_millis(OFFER_EXPIRY),
        permit,
    };

    let error = publish_with_permit(&mut fixture, DELEGATE, &param).expect_err("discounted price");
    assert_eq!(error, CreateOfferWithPermitError::PermitSignatureInvalid);
}

#[test]
fn a_permit_presented_by_another_account_is_refused() {
    let mut fixture = setup();
    let param = param(&fixture, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY);

    let error = publish_with_permit(&mut fixture, STRANGER, &param).expect_err("wrong presenter");
    assert_eq!(error, CreateOfferWithPermitError::PermitDelegateMismatch);
    assert!(read_offer(&fixture, 0).is_none(), "nothing was published");
}

#[test]
fn an_expired_permit_is_refused() {
    // The chain sits after the permit expiry but before the offer expiry.
    let mut fixture = setup_at(PERMIT_EXPIRY + 1_000);
    let param = param(&fixture, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY);

    let error = publish_with_permit(&mut fixture, DELEGATE, &param).expect_err("expired permit");
    assert_eq!(error, CreateOfferWithPermitError::PermitExpired);
}

#[test]
fn a_permit_that_outlives_the_offer_is_refused() {
    let mut fixture = setup();
    let param = param(&fixture, PRICE, OFFER_EXPIRY, OFFER_EXPIRY + 1_000);

    let error = publish_with_permit(&mut fixture, DELEGATE, &param).expect_err("permit outlives offer");
    assert_eq!(error, CreateOfferWithPermitError::PermitExpiryAfterOffer);
}

#[test]
fn tampered_terms_are_refused_before_the_signature_is_considered() {
    let mut fixture = setup();
    let mut param = param(&fixture, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY);
    // Change a field but keep the signed digest, so the offer no longer matches
    // the document the creator approved.
    param.terms.territory = "US".to_string();

    let error = publish_with_permit(&mut fixture, DELEGATE, &param).expect_err("tampered terms");
    assert_eq!(error, CreateOfferWithPermitError::TermsDigestMismatch);
}

#[test]
fn the_creator_can_still_publish_with_its_own_transaction() {
    let mut fixture = setup();
    let terms = terms();
    let param = CreateOfferParam {
        terms,
        price: Amount::from_micro_ccd(PRICE),
        expiry: Timestamp::from_timestamp_millis(OFFER_EXPIRY),
    };
    let result = fixture.chain.contract_update(
        Signer::with_one_key(),
        CREATOR,
        Address::Account(CREATOR),
        Energy::from(50_000),
        UpdateContractPayload {
            amount: Amount::zero(),
            address: fixture.contract,
            receive_name: OwnedReceiveName::new_unchecked("cleared.createOffer".to_string()),
            message: OwnedParameter::from_serial(&param).expect("parameter"),
        },
    );
    result.expect("the creator publishes directly");
    assert!(read_offer(&fixture, 0).is_some());
}

#[test]
fn another_account_cannot_publish_under_the_creators_name() {
    let mut fixture = setup();
    let param = CreateOfferParam {
        terms: terms(),
        price: Amount::from_micro_ccd(PRICE),
        expiry: Timestamp::from_timestamp_millis(OFFER_EXPIRY),
    };
    let result = fixture.chain.contract_update(
        Signer::with_one_key(),
        STRANGER,
        Address::Account(STRANGER),
        Energy::from(50_000),
        UpdateContractPayload {
            amount: Amount::zero(),
            address: fixture.contract,
            receive_name: OwnedReceiveName::new_unchecked("cleared.createOffer".to_string()),
            message: OwnedParameter::from_serial(&param).expect("parameter"),
        },
    );
    let error = result
        .expect_err("impersonation is refused")
        .parse_return_value::<CreateOfferError>()
        .expect("a typed rejection");
    assert_eq!(error, CreateOfferError::CreatorMismatch);
    assert!(read_offer(&fixture, 0).is_none());
}
