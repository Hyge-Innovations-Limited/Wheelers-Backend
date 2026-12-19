#![no_std]
//! Wheelers passkey smart wallet (plan: memory/plans/2026-12-19-passkey-smart-wallet.md).
//!
//! One contract per rider. The only keys that can move its coins are the
//! passkeys on the rider's phones (WebAuthn P-256, checked by the verifier
//! contract). Wheelers holds no key; its relayer only pays network fees.
//!
//! Built on OpenZeppelin's audited smart account (stellar-accounts 0.8.0).
//! Wheelers' rules on top of it:
//! - One context rule per coin (USDC, XLM), each with a daily cap enforced by
//!   the spending-limit policy, and one rule for the wallet's own settings.
//!   There is no catch-all (Default) rule and no `execute` entry point, so no
//!   path moves coins without passing a cap.
//! - Signer changes (add or remove a phone) wait 24 hours and any phone can
//!   cancel them meanwhile.
//! - Upgrades (Timi, 19 Dec, D1 + D6): approved by the owner's passkey, never
//!   a Wheelers admin key, and they take effect 48 hours later, cancellable.
//!   The contract address and balances stay the same.
//! - The OpenZeppelin functions that would change rules, signers or policies
//!   at once are switched off.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    panic_with_error, Address, BytesN, ContractExecutable, Env, IntoVal, Map, String, Val, Vec,
};
use stellar_accounts::{
    policies::spending_limit::SpendingLimitAccountParams,
    smart_account::{
        self, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType, Signer, SmartAccount,
        SmartAccountError,
    },
};

/// A new or removed phone takes effect after this long.
pub const SIGNER_DELAY_SECS: u64 = 24 * 60 * 60;
/// New wallet code takes effect after this long.
pub const UPGRADE_DELAY_SECS: u64 = 48 * 60 * 60;
/// Most pending phone changes at once (keeps storage and loops small).
pub const MAX_PENDING: u32 = 5;

/// About 30 and 120 days in ledgers (5 s each). Only this wallet's own
/// entry: the shared wallet code is kept alive by Wheelers separately
/// (extending it from here made the first wallet pay ~380 XLM on Testnet).
const TTL_THRESHOLD: u32 = 518_400;
const TTL_EXTEND_TO: u32 = 2_073_600;

fn extend_instance(e: &Env) {
    e.deployer()
        .extend_ttl_for_contract_instance(e.current_contract_address(), TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum WalletError {
    /// Rules, signers and policies change only through the delayed functions.
    Disabled = 100,
    /// The waiting period has not passed yet.
    NotReady = 101,
    /// Nothing is waiting under that id.
    NothingPending = 102,
    /// The last phone cannot be removed: the coins would be stuck.
    LastSigner = 103,
    /// Too many phone changes are waiting.
    TooManyPending = 104,
    /// The phone is already on the wallet (add) or not on it (remove).
    SignerState = 105,
    /// A cap must be above zero.
    BadLimit = 106,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct CoinLimit {
    /// The coin's contract (the Stellar asset contract for USDC or XLM).
    pub token: Address,
    /// Most that may leave the wallet in this coin per day, in its smallest unit.
    pub daily: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct SignerChange {
    pub add: bool,
    pub signer: Signer,
    pub ready_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct UpgradeChange {
    pub wasm_hash: BytesN<32>,
    pub ready_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    /// Version, starting at 1, +1 on each upgrade.
    Version,
    /// The context rule ids this wallet uses (one per coin, then the settings rule).
    Rules,
    /// The settings rule id.
    SelfRule,
    NextChangeId,
    SignerChanges,
    Upgrade,
}

#[contractevent]
#[derive(Clone)]
pub struct SignerChangeProposed {
    #[topic]
    pub id: u32,
    pub add: bool,
    pub signer: Signer,
    pub ready_at: u64,
}

#[contractevent]
#[derive(Clone)]
pub struct SignerChangeCancelled {
    #[topic]
    pub id: u32,
}

#[contractevent]
#[derive(Clone)]
pub struct SignerChangeApplied {
    #[topic]
    pub id: u32,
    pub add: bool,
    pub signer: Signer,
}

#[contractevent]
#[derive(Clone)]
pub struct UpgradeProposed {
    pub wasm_hash: BytesN<32>,
    pub ready_at: u64,
}

#[contractevent]
#[derive(Clone)]
pub struct UpgradeCancelled {
    pub wasm_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone)]
pub struct Upgraded {
    pub wasm_hash: BytesN<32>,
    pub version: u32,
}

fn self_auth(e: &Env) {
    e.current_contract_address().require_auth();
}

fn rules(e: &Env) -> Vec<u32> {
    e.storage().instance().get(&Key::Rules).unwrap()
}

fn changes(e: &Env) -> Map<u32, SignerChange> {
    e.storage().instance().get(&Key::SignerChanges).unwrap_or(Map::new(e))
}

fn signers_now(e: &Env) -> Vec<Signer> {
    let id: u32 = e.storage().instance().get(&Key::SelfRule).unwrap();
    smart_account::get_context_rule(e, id).signers
}

#[contract]
pub struct SmartWallet;

#[contractimpl]
impl SmartWallet {
    /// `signer`: the rider's first passkey (External signer: verifier
    /// contract + 65-byte P-256 public key). `policy`: the spending-limit
    /// policy contract. `limits`: one daily cap per coin. `period_ledgers`:
    /// the cap's window in ledgers (17280 is about a day).
    pub fn __constructor(
        e: &Env,
        signer: Signer,
        policy: Address,
        limits: Vec<CoinLimit>,
        period_ledgers: u32,
    ) {
        let signers = Vec::from_array(e, [signer]);
        let mut ids = Vec::new(e);
        for limit in limits.iter() {
            if limit.daily <= 0 || period_ledgers == 0 {
                panic_with_error!(e, WalletError::BadLimit);
            }
            let mut policies: Map<Address, Val> = Map::new(e);
            policies.set(
                policy.clone(),
                SpendingLimitAccountParams { spending_limit: limit.daily, period_ledgers }.into_val(e),
            );
            let rule = smart_account::add_context_rule(
                e,
                &ContextRuleType::CallContract(limit.token.clone()),
                &String::from_str(e, "coin"),
                None,
                &signers,
                &policies,
            );
            ids.push_back(rule.id);
        }
        let settings = smart_account::add_context_rule(
            e,
            &ContextRuleType::CallContract(e.current_contract_address()),
            &String::from_str(e, "settings"),
            None,
            &signers,
            &Map::new(e),
        );
        ids.push_back(settings.id);
        let store = e.storage().instance();
        store.set(&Key::Rules, &ids);
        store.set(&Key::SelfRule, &settings.id);
        store.set(&Key::Version, &1u32);
        store.set(&Key::NextChangeId, &1u32);
        extend_instance(e);
    }

    /// The context rule ids, one per coin in constructor order, then settings.
    pub fn rule_ids(e: &Env) -> Vec<u32> {
        rules(e)
    }

    pub fn version(e: &Env) -> u32 {
        e.storage().instance().get(&Key::Version).unwrap_or(1)
    }

    /// The passkeys that can sign today.
    pub fn signers(e: &Env) -> Vec<Signer> {
        signers_now(e)
    }

    pub fn signer_changes(e: &Env) -> Map<u32, SignerChange> {
        changes(e)
    }

    pub fn pending_upgrade(e: &Env) -> Option<UpgradeChange> {
        e.storage().instance().get(&Key::Upgrade)
    }

    /// Add (`add` true) or remove a phone, 24 hours from now. Signed by a
    /// current phone. Returns the change id.
    pub fn propose_signer_change(e: &Env, add: bool, signer: Signer) -> u32 {
        self_auth(e);
        let mut all = changes(e);
        if all.len() >= MAX_PENDING {
            panic_with_error!(e, WalletError::TooManyPending);
        }
        if signers_now(e).contains(&signer) != !add {
            panic_with_error!(e, WalletError::SignerState);
        }
        let store = e.storage().instance();
        let id: u32 = store.get(&Key::NextChangeId).unwrap_or(1);
        let ready_at = e.ledger().timestamp() + SIGNER_DELAY_SECS;
        all.set(id, SignerChange { add, signer: signer.clone(), ready_at });
        store.set(&Key::SignerChanges, &all);
        store.set(&Key::NextChangeId, &(id + 1));
        SignerChangeProposed { id, add, signer, ready_at }.publish(e);
        id
    }

    /// Any current phone can cancel a waiting change.
    pub fn cancel_signer_change(e: &Env, id: u32) {
        self_auth(e);
        let mut all = changes(e);
        if !all.contains_key(id) {
            panic_with_error!(e, WalletError::NothingPending);
        }
        all.remove(id);
        e.storage().instance().set(&Key::SignerChanges, &all);
        SignerChangeCancelled { id }.publish(e);
    }

    /// Anyone (the relayer) applies a change once its wait is over.
    pub fn apply_signer_change(e: &Env, id: u32) {
        let mut all = changes(e);
        let change = match all.get(id) {
            Some(c) => c,
            None => panic_with_error!(e, WalletError::NothingPending),
        };
        if e.ledger().timestamp() < change.ready_at {
            panic_with_error!(e, WalletError::NotReady);
        }
        let current = signers_now(e);
        if change.add {
            if current.contains(&change.signer) {
                panic_with_error!(e, WalletError::SignerState);
            }
            for rule in rules(e).iter() {
                smart_account::add_signer(e, rule, &change.signer);
            }
        } else {
            if !current.contains(&change.signer) {
                panic_with_error!(e, WalletError::SignerState);
            }
            if current.len() <= 1 {
                panic_with_error!(e, WalletError::LastSigner);
            }
            let signer_id = smart_account::get_signer_id(e, &change.signer);
            for rule in rules(e).iter() {
                smart_account::remove_signer(e, rule, signer_id);
            }
        }
        all.remove(id);
        e.storage().instance().set(&Key::SignerChanges, &all);
        SignerChangeApplied { id, add: change.add, signer: change.signer }.publish(e);
    }

    /// The owner approves new wallet code (uploaded by Wheelers first). It
    /// takes effect 48 hours later. A new proposal replaces a waiting one.
    pub fn propose_upgrade(e: &Env, wasm_hash: BytesN<32>) {
        self_auth(e);
        let ready_at = e.ledger().timestamp() + UPGRADE_DELAY_SECS;
        e.storage()
            .instance()
            .set(&Key::Upgrade, &UpgradeChange { wasm_hash: wasm_hash.clone(), ready_at });
        UpgradeProposed { wasm_hash, ready_at }.publish(e);
    }

    pub fn cancel_upgrade(e: &Env) {
        self_auth(e);
        let pending: Option<UpgradeChange> = e.storage().instance().get(&Key::Upgrade);
        let Some(up) = pending else { panic_with_error!(e, WalletError::NothingPending) };
        e.storage().instance().remove(&Key::Upgrade);
        UpgradeCancelled { wasm_hash: up.wasm_hash }.publish(e);
    }

    /// Anyone (the relayer) applies an approved upgrade once its wait is over.
    /// The address and the stored rules, phones and caps stay as they are.
    pub fn apply_upgrade(e: &Env) {
        let store = e.storage().instance();
        let pending: Option<UpgradeChange> = store.get(&Key::Upgrade);
        let Some(up) = pending else { panic_with_error!(e, WalletError::NothingPending) };
        if e.ledger().timestamp() < up.ready_at {
            panic_with_error!(e, WalletError::NotReady);
        }
        let version: u32 = store.get(&Key::Version).unwrap_or(1) + 1;
        store.set(&Key::Version, &version);
        store.remove(&Key::Upgrade);
        e.deployer().update_current_contract(ContractExecutable::Wasm(up.wasm_hash.clone()));
        Upgraded { wasm_hash: up.wasm_hash, version }.publish(e);
    }

    /// Keeps the wallet's own entry alive on the network (anyone may pay for it).
    pub fn extend_ttl(e: &Env) {
        extend_instance(e);
    }
}

#[contractimpl]
impl CustomAccountInterface for SmartWallet {
    type Error = SmartAccountError;
    type Signature = AuthPayload;

    fn __check_auth(
        e: Env,
        signature_payload: Hash<32>,
        signatures: AuthPayload,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Self::Error> {
        smart_account::do_check_auth(&e, &signature_payload, &signatures, &auth_contexts)
    }
}

/// Read functions stay as OpenZeppelin wrote them; every function that would
/// change rules, phones or caps at once is switched off.
#[contractimpl(contracttrait)]
impl SmartAccount for SmartWallet {
    fn add_context_rule(
        e: &Env,
        _context_type: ContextRuleType,
        _name: String,
        _valid_until: Option<u32>,
        _signers: Vec<Signer>,
        _policies: Map<Address, Val>,
    ) -> ContextRule {
        panic_with_error!(e, WalletError::Disabled)
    }

    fn update_context_rule_name(e: &Env, _context_rule_id: u32, _name: String) -> ContextRule {
        panic_with_error!(e, WalletError::Disabled)
    }

    fn update_context_rule_valid_until(
        e: &Env,
        _context_rule_id: u32,
        _valid_until: Option<u32>,
    ) -> ContextRule {
        panic_with_error!(e, WalletError::Disabled)
    }

    fn remove_context_rule(e: &Env, _context_rule_id: u32) {
        panic_with_error!(e, WalletError::Disabled)
    }

    fn add_signer(e: &Env, _context_rule_id: u32, _signer: Signer) -> u32 {
        panic_with_error!(e, WalletError::Disabled)
    }

    fn remove_signer(e: &Env, _context_rule_id: u32, _signer_id: u32) {
        panic_with_error!(e, WalletError::Disabled)
    }

    fn add_policy(e: &Env, _context_rule_id: u32, _policy: Address, _install_param: Val) -> u32 {
        panic_with_error!(e, WalletError::Disabled)
    }

    fn remove_policy(e: &Env, _context_rule_id: u32, _policy_id: u32) {
        panic_with_error!(e, WalletError::Disabled)
    }
}

#[cfg(test)]
mod test;
