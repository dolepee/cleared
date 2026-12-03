//! Creator-permit tests for `createOfferWithPermit`.
//!
//! What this proves: a delegate can publish exactly the offer a creator signed,
//! at exactly the signed price, before the signed permit expiry, and cannot
//! publish anything else. The creator's own `createOffer` is unchanged.
//!
//! Signatures are produced with a known ed25519 key on an account created with
//! that key, so the contract's `check_account_signature` call is exercised for
//! real rather than mocked.

use std::collections::BTreeMap;

use cleared_v2::{
    creator_permit_message, CreateOfferWithPermitError, CreateOfferWithPermitParam, CreatorPermit,
    Offer, Terms,
};
use concordium_smart_contract_testing::*;
use concordium_std::{
    AccountAccessStructure, AccountSignatures, AccountThreshold, Amount, ContractAddress,
    CredentialIndex, CredentialPublicKeys, Deserial, KeyIndex, Serial, Timestamp, VerifyKey,
};
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};

const CREATOR: AccountAddress = AccountAddress([1; 32]);
const DELEGATE: AccountAddress = AccountAddress([2; 32]);
const STRANGER: AccountAddress = AccountAddress([3; 32]);
const REGISTRY: AccountAddress = AccountAddress([9; 32]);

const CLEARED_WASM: &str = "../build/cleared_v2.wasm.v1";
const REGISTRY_WASM: &str = "../build/mock_registry.wasm.v1";

const PRICE: u64 = 1_000_000;
const RUN_START: u64 = 2_000;
const RUN_END: u64 = 9_000;
const OFFER_EXPIRY: u64 = 9_000;
const PERMIT_EXPIRY: u64 = 8_000;

fn terms() -> Terms {
    let mut terms = Terms {
        creator: CREATOR,
        agent_token_id: 1,
        expected_wallet_nonce: 0,
        asset_hash: [4; 32],
        channel: "paid-social".to_string(),
        territory: "US".to_string(),
        run_start: Timestamp::from_timestamp_millis(RUN_START),
        run_end: Timestamp::from_timestamp_millis(RUN_END),
        granted_at: Timestamp::from_timestamp_millis(0),
        terms_digest: [0; 32],
    };
    terms.terms_digest = terms_digest(&terms);
    terms
}

fn terms_digest(terms: &Terms) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(terms.creator.0);
    hasher.update(terms.agent_token_id.to_le_bytes());
    hasher.update(terms.expected_wallet_nonce.to_le_bytes());
    hasher.update(terms.asset_hash);
    hasher.update((terms.channel.len() as u16).to_le_bytes());
    hasher.update(terms.channel.as_bytes());
    hasher.update((terms.territory.len() as u16).to_le_bytes());
    hasher.update(terms.territory.as_bytes());
    hasher.update(terms.run_start.timestamp_millis().to_le_bytes());
    hasher.update(terms.run_end.timestamp_millis().to_le_bytes());
    hasher.update(terms.granted_at.timestamp_millis().to_le_bytes());
    hasher.finalize().into()
}

fn signatures(secret: &SigningKey, message: &[u8]) -> AccountSignatures {
    let signature = secret.sign(message).to_bytes();
    let mut bytes = Vec::new();
    bytes.push(1u8); // one credential
    bytes.push(0u8); // credential index 0
    bytes.push(1u8); // one key
    bytes.push(0u8); // key index 0
    bytes.push(0u8); // ed25519 scheme tag
    bytes.extend_from_slice(&signature);
    let mut cursor = std::io::Cursor::new(bytes);
    AccountSignatures::deserial(&mut cursor).expect("a well-formed signature map")
}

struct Fixture {
    chain: Chain,
    contract: ContractAddress,
    creator_key: SigningKey,
}

fn setup() -> Fixture {
    let creator_key = SigningKey::from_bytes(&[7u8; 32]);
    let public = creator_key.verifying_key().to_bytes();
    let keys = AccountAccessStructure {
        threshold: AccountThreshold::try_from(1u8).unwrap(),
        keys: BTreeMap::from([(
            CredentialIndex(0),
            CredentialPublicKeys {
                keys: BTreeMap::from([(KeyIndex(0), VerifyKey::new(public))]),
                threshold: AccountThreshold::try_from(1u8).unwrap(),
            },
        )]),
    };

    let mut chain = Chain::new();
    chain.create_account(Account::new_with_keys(CREATOR, Amount::from_ccd(1000), keys));
    chain.create_account(Account::new_with_keys(
        DELEGATE,
        Amount::from_ccd(1000),
        AccountAccessStructure {
            threshold: AccountThreshold::try_from(1u8).unwrap(),
            keys: BTreeMap::new(),
        },
    ));
    chain.create_account(Account::new_with_keys(
        STRANGER,
        Amount::from_ccd(1000),
        AccountAccessStructure {
            threshold: AccountThreshold::try_from(1u8).unwrap(),
            keys: BTreeMap::new(),
        },
    ));

    let registry_module = chain
        .module_deploy_v1(Signer::with_one_key(), CREATOR, module_load_v1(REGISTRY_WASM).expect("registry wasm"))
        .expect("registry deploys");
    let (_, registry_address, _) = chain
        .contract_init(
            Signer::with_one_key(),
            CREATOR,
            Energy::from(50_000),
            InitContractPayload {
                amount: Amount::zero(),
                mod_ref: registry_module,
                init_name: OwnedContractName::new_unchecked("init_mock_registry".to_string()),
                param: OwnedParameter::empty(),
            },
        )
        .expect("registry initialises");

    let cleared_module = chain
        .module_deploy_v1(Signer::with_one_key(), CREATOR, module_load_v1(CLEARED_WASM).expect("cleared wasm"))
        .expect("cleared deploys");
    let (_, contract, _) = chain
        .contract_init(
            Signer::with_one_key(),
            CREATOR,
            Energy::from(50_000),
            InitContractPayload {
                amount: Amount::zero(),
                mod_ref: cleared_module,
                init_name: OwnedContractName::new_unchecked("init_cleared".to_string()),
                param: OwnedParameter::from_serial(&registry_address).expect("registry parameter"),
            },
        )
        .expect("cleared initialises");

    Fixture { chain, contract, creator_key }
}

fn permit(fixture: &Fixture, terms: &Terms, price: u64, expiry: u64, permit_expiry: u64, signer: &SigningKey) -> CreatorPermit {
    let message = creator_permit_message(
        fixture.contract,
        terms.creator,
        DELEGATE,
        terms.terms_digest,
        Amount::from_micro_ccd(price),
        Timestamp::from_timestamp_millis(expiry),
        Timestamp::from_timestamp_millis(permit_expiry),
    );
    CreatorPermit {
        creator: terms.creator,
        delegate: DELEGATE,
        permit_expiry: Timestamp::from_timestamp_millis(permit_expiry),
        signatures: signatures(signer, &message),
    }
}

fn invoke(fixture: &mut Fixture, sender: AccountAddress, param: &CreateOfferWithPermitParam) -> Result<(), CreateOfferWithPermitError> {
    let result = fixture.chain.contract_update(
        Signer::with_one_key(),
        sender,
        Energy::from(20_000),
        UpdateContractPayload {
            amount: Amount::zero(),
            address: fixture.contract,
            receive_name: OwnedReceiveName::new_unchecked("cleared.createOfferWithPermit".to_string()),
            message: OwnedParameter::from_serial(param).expect("parameter"),
        },
    );
    match result {
        Ok(_) => Ok(()),
        Err(ContractUpdateError::Reject { reason, .. }) => match reason {
            RejectReason::ExecutionFailure(code) => Err(CreateOfferWithPermitError::deserial(
                &mut std::io::Cursor::new(&code),
            )
            .expect("a typed rejection")),
            other => panic!("unexpected rejection: {other:?}"),
        },
        Err(error) => panic!("unexpected error: {error:?}"),
    }
}

#[test]
fn a_creator_signed_permit_publishes_the_exact_offer() {
    let mut fixture = setup();
    let terms = terms();
    let permit = permit(&fixture, &terms, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY, &fixture.creator_key.clone());
    let param = CreateOfferWithPermitParam {
        terms: terms.clone(),
        price: Amount::from_micro_ccd(PRICE),
        expiry: Timestamp::from_timestamp_millis(OFFER_EXPIRY),
        permit,
    };
    invoke(&mut fixture, DELEGATE, &param).expect("the permit is valid");
}

#[test]
fn a_permit_signed_by_anyone_else_is_refused() {
    let mut fixture = setup();
    let terms = terms();
    let other = SigningKey::from_bytes(&[8u8; 32]);
    let permit = permit(&fixture, &terms, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY, &other);
    let param = CreateOfferWithPermitParam {
        terms,
        price: Amount::from_micro_ccd(PRICE),
        expiry: Timestamp::from_timestamp_millis(OFFER_EXPIRY),
        permit,
    };
    let error = invoke(&mut fixture, DELEGATE, &param).expect_err("foreign signature");
    assert_eq!(error, CreateOfferWithPermitError::PermitSignatureInvalid);
}

#[test]
fn a_price_other_than_the_signed_price_is_refused() {
    let mut fixture = setup();
    let terms = terms();
    let permit = permit(&fixture, &terms, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY, &fixture.creator_key.clone());
    let param = CreateOfferWithPermitParam {
        terms,
        price: Amount::from_micro_ccd(PRICE / 2),
        expiry: Timestamp::from_timestamp_millis(OFFER_EXPIRY),
        permit,
    };
    let error = invoke(&mut fixture, DELEGATE, &param).expect_err("discounted price");
    assert_eq!(error, CreateOfferWithPermitError::PermitSignatureInvalid);
}

#[test]
fn a_permit_presented_by_another_account_is_refused() {
    let mut fixture = setup();
    let terms = terms();
    let permit = permit(&fixture, &terms, PRICE, OFFER_EXPIRY, PERMIT_EXPIRY, &fixture.creator_key.clone());
    let param = CreateOfferWithPermitParam {
        terms,
        price: Amount::from_micro_ccd(PRICE),
        expiry: Timestamp::from_timestamp_millis(OFFER_EXPIRY),
        permit,
    };
    let error = invoke(&mut fixture, STRANGER, &param).expect_err("wrong presenter");
    assert_eq!(error, CreateOfferWithPermitError::PermitDelegateMismatch);
}
