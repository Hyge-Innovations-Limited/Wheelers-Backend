extern crate std;

use super::*;
use p256::{
    ecdsa::{signature::hazmat::PrehashSigner, Signature, SigningKey},
    elliptic_curve::sec1::ToEncodedPoint,
    SecretKey,
};
use soroban_sdk::{
    auth::ContractContext,
    map,
    testutils::{Address as _, Ledger},
    token::StellarAssetClient,
    vec,
    xdr::ToXdr,
    Bytes, Symbol,
};
use stellar_accounts::{
    smart_account::AuthDigestPreimage,
    verifiers::{
        utils::base64_url_encode,
        webauthn::{WebAuthnSigData, AUTH_DATA_FLAGS_UP, AUTH_DATA_FLAGS_UV},
    },
};
use wheelers_spending_limit_policy::SpendingLimitPolicyContract;
use wheelers_webauthn_verifier::WebauthnVerifierContract;

const WALLET_WASM: &[u8] = include_bytes!("../testdata/wheelers_smart_wallet.wasm");
/// 7 decimals, like USDC and XLM on Stellar.
const UNIT: i128 = 10_000_000;

struct Phone {
    key: SigningKey,
    key_data: Bytes,
}

fn phone(e: &Env, seed: u8) -> Phone {
    let secret = SecretKey::from_slice(&[seed; 32]).unwrap();
    let public = secret.public_key().to_encoded_point(false).to_bytes();
    let mut key_data = Bytes::from_slice(e, &public);
    key_data.extend_from_array(&[seed; 16]); // credential id
    Phone { key: SigningKey::from(&secret), key_data }
}

/// What the phone's passkey returns for a challenge, as WebAuthn does it.
fn passkey_sign(e: &Env, p: &Phone, challenge: &BytesN<32>) -> Bytes {
    let mut encoded = [0u8; 43];
    base64_url_encode(&mut encoded, &challenge.to_array());
    let json = std::format!(
        r#"{{"type":"webauthn.get","challenge":"{}","origin":"https://wheelersng.com","crossOrigin":false}}"#,
        std::str::from_utf8(&encoded).unwrap()
    );
    let client_data = Bytes::from_slice(e, json.as_bytes());
    let mut auth = [0u8; 37];
    auth[32] = AUTH_DATA_FLAGS_UP | AUTH_DATA_FLAGS_UV;
    let authenticator_data = Bytes::from_array(e, &auth);
    let mut msg = authenticator_data.clone();
    msg.extend_from_array(&e.crypto().sha256(&client_data).to_array());
    let digest = e.crypto().sha256(&msg).to_array();
    let sig: Signature = p.key.sign_prehash(&digest).unwrap();
    let sig = sig.normalize_s().unwrap_or(sig).to_bytes();
    let mut raw = [0u8; 64];
    raw.copy_from_slice(&sig);
    WebAuthnSigData {
        signature: BytesN::from_array(e, &raw),
        authenticator_data,
        client_data,
    }
    .to_xdr(e)
}

struct Setup {
    e: Env,
    wallet: Address,
    verifier: Address,
    usdc: Address,
    xlm: Address,
    owner: Phone,
}

impl Setup {
    fn client(&self) -> SmartWalletClient<'_> {
        SmartWalletClient::new(&self.e, &self.wallet)
    }
    fn signer(&self, p: &Phone) -> Signer {
        Signer::External(self.verifier.clone(), p.key_data.clone())
    }
    fn wait(&self, secs: u64) {
        let now = self.e.ledger().timestamp();
        self.e.ledger().set_timestamp(now + secs);
    }

    /// Runs the wallet's own signature check for one transfer, signed by
    /// `by`, claiming the context rule `rule`. This is the check the network
    /// runs before a transfer out of the wallet.
    fn try_transfer_auth(&self, by: &Phone, token: &Address, amount: i128, rule: u32) -> bool {
        let e = &self.e;
        let to = Address::generate(e);
        let context = Context::Contract(ContractContext {
            contract: token.clone(),
            fn_name: Symbol::new(e, "transfer"),
            args: vec![e, self.wallet.into_val(e), to.into_val(e), amount.into_val(e)],
        });
        self.try_auth(by, vec![e, context], vec![e, rule])
    }

    fn try_auth(&self, by: &Phone, contexts: Vec<Context>, rule_ids: Vec<u32>) -> bool {
        let e = &self.e;
        let payload = BytesN::from_array(e, &[7u8; 32]);
        let digest = AuthDigestPreimage {
            account: self.wallet.clone(),
            signature_payload: payload.clone(),
            context_rule_ids: rule_ids.clone(),
        }
        .digest(e);
        let auth = AuthPayload {
            signers: map![e, (self.signer(by), passkey_sign(e, by, &digest))],
            context_rule_ids: rule_ids,
        };
        e.try_invoke_contract_check_auth::<SmartAccountError>(
            &self.wallet,
            &payload,
            auth.into_val(e),
            &contexts,
        )
        .is_ok()
    }
}

fn setup(wasm: bool) -> Setup {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().set_timestamp(1_766_000_000);
    // A real network ledger number: the cap's window counts back from it.
    e.ledger().set_sequence_number(61_000_000);
    let verifier = e.register(WebauthnVerifierContract, ());
    let policy = e.register(SpendingLimitPolicyContract, ());
    let issuer = Address::generate(&e);
    let usdc = e.register_stellar_asset_contract_v2(issuer.clone()).address();
    let xlm = e.register_stellar_asset_contract_v2(issuer).address();
    let owner = phone(&e, 1);
    let signer = Signer::External(verifier.clone(), owner.key_data.clone());
    let limits = vec![
        &e,
        CoinLimit { token: usdc.clone(), daily: 500 * UNIT },
        CoinLimit { token: xlm.clone(), daily: 4_000 * UNIT },
    ];
    let args = (signer, policy, limits, 17_280u32);
    let wallet = if wasm { e.register(WALLET_WASM, args) } else { e.register(SmartWallet, args) };
    StellarAssetClient::new(&e, &usdc).mint(&wallet, &(1_000 * UNIT));
    StellarAssetClient::new(&e, &xlm).mint(&wallet, &(10_000 * UNIT));
    Setup { e, wallet, verifier, usdc, xlm, owner }
}

#[test]
fn starts_with_one_phone_three_rules_version_one() {
    let s = setup(false);
    let c = s.client();
    assert_eq!(c.version(), 1);
    assert_eq!(c.signers(), vec![&s.e, s.signer(&s.owner)]);
    let ids = c.rule_ids();
    assert_eq!(ids.len(), 3);
    assert_eq!(
        c.get_context_rule(&ids.get(0).unwrap()).context_type,
        ContextRuleType::CallContract(s.usdc.clone())
    );
    assert_eq!(
        c.get_context_rule(&ids.get(1).unwrap()).context_type,
        ContextRuleType::CallContract(s.xlm.clone())
    );
    assert_eq!(
        c.get_context_rule(&ids.get(2).unwrap()).context_type,
        ContextRuleType::CallContract(s.wallet.clone())
    );
    assert_eq!(c.get_context_rules_count(), 3);
}

// ── The passkey and the daily cap, through the real signature check ──

#[test]
fn owner_passkey_sends_within_the_cap() {
    let s = setup(false);
    let usdc_rule = s.client().rule_ids().get(0).unwrap();
    assert!(s.try_transfer_auth(&s.owner, &s.usdc, 100 * UNIT, usdc_rule));
}

#[test]
fn cap_holds_across_sends_in_a_day_and_frees_up_after() {
    let s = setup(false);
    let usdc_rule = s.client().rule_ids().get(0).unwrap();
    assert!(!s.try_transfer_auth(&s.owner, &s.usdc, 501 * UNIT, usdc_rule));
    assert!(s.try_transfer_auth(&s.owner, &s.usdc, 400 * UNIT, usdc_rule));
    assert!(!s.try_transfer_auth(&s.owner, &s.usdc, 101 * UNIT, usdc_rule));
    assert!(s.try_transfer_auth(&s.owner, &s.usdc, 100 * UNIT, usdc_rule));
    // A day of ledgers later the window has moved on.
    let seq = s.e.ledger().sequence();
    s.e.ledger().set_sequence_number(seq + 17_281);
    assert!(s.try_transfer_auth(&s.owner, &s.usdc, 400 * UNIT, usdc_rule));
}

#[test]
fn each_coin_has_its_own_cap() {
    let s = setup(false);
    let ids = s.client().rule_ids();
    let (usdc_rule, xlm_rule) = (ids.get(0).unwrap(), ids.get(1).unwrap());
    assert!(s.try_transfer_auth(&s.owner, &s.usdc, 500 * UNIT, usdc_rule));
    assert!(s.try_transfer_auth(&s.owner, &s.xlm, 4_000 * UNIT, xlm_rule));
    assert!(!s.try_transfer_auth(&s.owner, &s.xlm, 1, xlm_rule));
}

#[test]
fn no_rule_lets_a_send_skip_the_cap() {
    let s = setup(false);
    let ids = s.client().rule_ids();
    // The settings rule has no cap: claiming it for a USDC send must fail.
    assert!(!s.try_transfer_auth(&s.owner, &s.usdc, 900 * UNIT, ids.get(2).unwrap()));
    // The XLM rule for a USDC send: wrong coin, must fail.
    assert!(!s.try_transfer_auth(&s.owner, &s.usdc, 900 * UNIT, ids.get(1).unwrap()));
    // A rule id that does not exist.
    assert!(!s.try_transfer_auth(&s.owner, &s.usdc, 1 * UNIT, 99));
}

#[test]
fn a_stranger_passkey_cannot_send() {
    let s = setup(false);
    let usdc_rule = s.client().rule_ids().get(0).unwrap();
    let stranger = phone(&s.e, 9);
    assert!(!s.try_transfer_auth(&stranger, &s.usdc, 1 * UNIT, usdc_rule));
}

#[test]
fn a_signature_for_another_payload_is_refused() {
    let s = setup(false);
    let e = &s.e;
    let usdc_rule = s.client().rule_ids().get(0).unwrap();
    let rules = vec![e, usdc_rule];
    let other = AuthDigestPreimage {
        account: s.wallet.clone(),
        signature_payload: BytesN::from_array(e, &[8u8; 32]),
        context_rule_ids: rules.clone(),
    }
    .digest(e);
    let auth = AuthPayload {
        signers: map![e, (s.signer(&s.owner), passkey_sign(e, &s.owner, &other))],
        context_rule_ids: rules,
    };
    let context = Context::Contract(ContractContext {
        contract: s.usdc.clone(),
        fn_name: Symbol::new(e, "transfer"),
        args: vec![e, s.wallet.into_val(e), Address::generate(e).into_val(e), (1 * UNIT).into_val(e)],
    });
    let res = e.try_invoke_contract_check_auth::<SmartAccountError>(
        &s.wallet,
        &BytesN::from_array(e, &[7u8; 32]),
        auth.into_val(e),
        &vec![e, context],
    );
    assert!(res.is_err());
}

#[test]
fn settings_calls_need_the_owner_passkey() {
    let s = setup(false);
    let e = &s.e;
    let settings = s.client().rule_ids().get(2).unwrap();
    let context = Context::Contract(ContractContext {
        contract: s.wallet.clone(),
        fn_name: Symbol::new(e, "propose_upgrade"),
        args: vec![e, BytesN::from_array(e, &[1u8; 32]).into_val(e)],
    });
    assert!(s.try_auth(&s.owner, vec![e, context.clone()], vec![e, settings]));
    assert!(!s.try_auth(&phone(e, 9), vec![e, context], vec![e, settings]));
}

// ── Switched-off OpenZeppelin functions ──

#[test]
fn instant_rule_signer_and_policy_changes_are_off() {
    let s = setup(false);
    let c = s.client();
    let rule = c.rule_ids().get(0).unwrap();
    let other = s.signer(&phone(&s.e, 2));
    assert!(c.try_add_signer(&rule, &other).is_err());
    assert!(c.try_remove_signer(&rule, &0).is_err());
    assert!(c.try_remove_policy(&rule, &0).is_err());
    assert!(c.try_add_policy(&rule, &Address::generate(&s.e), &().into_val(&s.e)).is_err());
    assert!(c.try_remove_context_rule(&rule).is_err());
    assert!(c.try_update_context_rule_valid_until(&rule, &Some(1)).is_err());
    assert!(c
        .try_add_context_rule(
            &ContextRuleType::Default,
            &String::from_str(&s.e, "x"),
            &None,
            &vec![&s.e, other],
            &Map::new(&s.e),
        )
        .is_err());
    assert_eq!(c.get_context_rules_count(), 3);
}

// ── Adding and removing phones: 24 hours, cancellable ──

#[test]
fn a_new_phone_waits_24_hours_then_signs() {
    let s = setup(false);
    let c = s.client();
    let new = phone(&s.e, 2);
    let id = c.propose_signer_change(&true, &s.signer(&new));
    assert_eq!(c.signers().len(), 1);
    s.wait(SIGNER_DELAY_SECS - 1);
    assert!(c.try_apply_signer_change(&id).is_err());
    s.wait(1);
    c.apply_signer_change(&id);
    assert_eq!(c.signers().len(), 2);
    let usdc_rule = c.rule_ids().get(0).unwrap();
    assert!(s.try_transfer_auth(&new, &s.usdc, 1 * UNIT, usdc_rule));
    assert!(c.signer_changes().is_empty());
}

#[test]
fn a_waiting_phone_can_be_cancelled_and_never_signs() {
    let s = setup(false);
    let c = s.client();
    let thief = phone(&s.e, 3);
    let id = c.propose_signer_change(&true, &s.signer(&thief));
    c.cancel_signer_change(&id);
    s.wait(SIGNER_DELAY_SECS * 2);
    assert!(c.try_apply_signer_change(&id).is_err());
    assert_eq!(c.signers().len(), 1);
    let usdc_rule = c.rule_ids().get(0).unwrap();
    assert!(!s.try_transfer_auth(&thief, &s.usdc, 1 * UNIT, usdc_rule));
}

#[test]
fn removing_a_phone_also_waits_and_the_last_phone_stays() {
    let s = setup(false);
    let c = s.client();
    let owner = s.signer(&s.owner);
    // Only one phone: removing it is refused when applied.
    let id = c.propose_signer_change(&false, &owner);
    s.wait(SIGNER_DELAY_SECS);
    assert!(c.try_apply_signer_change(&id).is_err());
    c.cancel_signer_change(&id);
    // With two phones, removal works after the wait.
    let second = s.signer(&phone(&s.e, 2));
    let add = c.propose_signer_change(&true, &second);
    s.wait(SIGNER_DELAY_SECS);
    c.apply_signer_change(&add);
    let remove = c.propose_signer_change(&false, &owner);
    s.wait(SIGNER_DELAY_SECS - 1);
    assert!(c.try_apply_signer_change(&remove).is_err());
    s.wait(1);
    c.apply_signer_change(&remove);
    assert_eq!(c.signers(), vec![&s.e, second]);
    let usdc_rule = c.rule_ids().get(0).unwrap();
    assert!(!s.try_transfer_auth(&s.owner, &s.usdc, 1 * UNIT, usdc_rule));
}

#[test]
fn signer_changes_are_checked_and_limited() {
    let s = setup(false);
    let c = s.client();
    // Adding a phone that is already there, or removing one that is not.
    assert!(c.try_propose_signer_change(&true, &s.signer(&s.owner)).is_err());
    assert!(c.try_propose_signer_change(&false, &s.signer(&phone(&s.e, 2))).is_err());
    for i in 0..MAX_PENDING {
        c.propose_signer_change(&true, &s.signer(&phone(&s.e, 10 + i as u8)));
    }
    assert!(c.try_propose_signer_change(&true, &s.signer(&phone(&s.e, 40))).is_err());
}

#[test]
fn nobody_else_can_propose_or_cancel() {
    let s = setup(false);
    let c = s.client();
    // Drop every mocked auth: calls now need the wallet's real signature.
    s.e.set_auths(&[]);
    assert!(c.try_propose_signer_change(&true, &s.signer(&phone(&s.e, 2))).is_err());
    assert!(c.try_propose_upgrade(&BytesN::from_array(&s.e, &[1u8; 32])).is_err());
    assert!(c.try_cancel_upgrade().is_err());
    assert!(c.try_cancel_signer_change(&1).is_err());
}

// ── Upgrades: owner approves, 48 hours, same address, same data ──

#[test]
fn upgrade_waits_48_hours_keeps_address_phones_caps_and_pending_changes() {
    let s = setup(false);
    let e = &s.e;
    let c = s.client();
    let hash = e.deployer().upload_contract_wasm(WALLET_WASM);
    // A phone change started before the upgrade.
    let new = phone(e, 2);
    let change = c.propose_signer_change(&true, &s.signer(&new));
    // Some of today's cap already used.
    let usdc_rule = c.rule_ids().get(0).unwrap();
    assert!(s.try_transfer_auth(&s.owner, &s.usdc, 300 * UNIT, usdc_rule));

    c.propose_upgrade(&hash);
    assert_eq!(c.pending_upgrade().unwrap().wasm_hash, hash);
    s.wait(UPGRADE_DELAY_SECS - 1);
    assert!(c.try_apply_upgrade().is_err());
    s.wait(1);
    c.apply_upgrade();

    let after = SmartWalletClient::new(e, &s.wallet);
    assert_eq!(after.version(), 2);
    assert!(after.pending_upgrade().is_none());
    assert_eq!(after.signers(), vec![e, s.signer(&s.owner)]);
    assert_eq!(after.rule_ids(), c.rule_ids());
    // The phone change started before still finishes under the new code.
    after.apply_signer_change(&change);
    assert_eq!(after.signers().len(), 2);
    // The cap remembers what was spent before the upgrade.
    assert!(!s.try_transfer_auth(&s.owner, &s.usdc, 201 * UNIT, usdc_rule));
    assert!(s.try_transfer_auth(&new, &s.usdc, 200 * UNIT, usdc_rule));
    // Balances untouched.
    assert_eq!(soroban_sdk::token::TokenClient::new(e, &s.usdc).balance(&s.wallet), 1_000 * UNIT);
}

#[test]
fn a_cancelled_upgrade_never_happens() {
    let s = setup(true);
    let c = s.client();
    let hash = s.e.deployer().upload_contract_wasm(WALLET_WASM);
    c.propose_upgrade(&hash);
    c.cancel_upgrade();
    s.wait(UPGRADE_DELAY_SECS * 2);
    assert!(c.try_apply_upgrade().is_err());
    assert_eq!(c.version(), 1);
}

#[test]
fn bad_caps_are_refused_at_creation() {
    let e = Env::default();
    let verifier = e.register(WebauthnVerifierContract, ());
    let policy = e.register(SpendingLimitPolicyContract, ());
    let usdc = e.register_stellar_asset_contract_v2(Address::generate(&e)).address();
    let signer = Signer::External(verifier, phone(&e, 1).key_data);
    let limits = vec![&e, CoinLimit { token: usdc, daily: 0 }];
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        e.register(SmartWallet, (signer, policy, limits, 17_280u32));
    }));
    assert!(res.is_err());
}

