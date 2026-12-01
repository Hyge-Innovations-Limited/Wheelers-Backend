#![no_std]
//! Wheelers trip escrow (Stellar Testnet).
//!
//! Holds a trip's fare from the moment the rider picks a driver until the trip ends. Whatever happens, the fare can only
//! go to three places, all fixed when it is locked: the rider, that trip's driver, and Wheelers' commission account.
//!
//!   lock ── arrive ── start ── release        the driver is paid, and Wheelers its commission
//!     │        │         │
//!     │        │         └─ expire ── resolve  not finished in time: frozen; the admin refunds or pays, nothing else
//!     │        └─ rider cancels: the fee to the driver, the rest back
//!     └─ rider cancels: all of it back          (the driver cancels, before the start: all of it back)

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token, Address, BytesN, Env,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    AlreadyLocked = 1,
    NoSuchTrip = 2,
    BadAmount = 3,
    BadRules = 4,
    WrongState = 5,
    Expired = 6,
    NotExpired = 7,
    Paused = 8,
    CannotReceive = 9,
    SameParty = 10,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum State {
    Locked = 0,
    Arrived = 1,
    Started = 2,
    Released = 3,
    Cancelled = 4,
    Frozen = 5,
    Resolved = 6,
}

/// One trip. Everything that decides where the money goes is written at lock and never changes.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Trip {
    pub rider: Address,
    pub driver: Address,
    /// Wheelers' commission account.
    pub treasury: Address,
    pub amount: i128,
    /// The part of `amount` that is Wheelers', when the driver is paid.
    pub commission: i128,
    /// The driver's share when the rider cancels after the driver arrived, in basis points.
    pub cancel_fee_bps: u32,
    pub locked_at: u64,
    pub expires_at: u64,
    pub state: State,
}

/// For trips locked from now on; a trip already locked keeps its own.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rules {
    pub cancel_fee_bps: u32,
    pub expiry_secs: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// Resolves frozen trips, and changes the rules for new ones.
    pub admin: Address,
    /// The Wheelers backend: vouches for a lock, an arrival, a start and a release.
    pub operator: Address,
    pub treasury: Address,
    pub token: Address,
    pub rules: Rules,
    /// Stops new locks only. Money already here can always leave.
    pub paused: bool,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Outcome {
    RefundRider = 0,
    PayDriver = 1,
}

#[contracttype]
enum Key {
    Config,
    Trip(BytesN<32>),
}

/* ── events: one for every change, so anyone can follow every fare ── */

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Locked {
    #[topic]
    pub trip: BytesN<32>,
    pub rider: Address,
    pub driver: Address,
    pub amount: i128,
    pub commission: i128,
    pub expires_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Arrived {
    #[topic]
    pub trip: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Started {
    #[topic]
    pub trip: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Released {
    #[topic]
    pub trip: BytesN<32>,
    pub to_driver: i128,
    pub to_treasury: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Cancelled {
    #[topic]
    pub trip: BytesN<32>,
    pub by_rider: bool,
    pub to_rider: i128,
    pub to_driver: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Frozen {
    #[topic]
    pub trip: BytesN<32>,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Resolved {
    #[topic]
    pub trip: BytesN<32>,
    pub outcome: Outcome,
}

const BPS: i128 = 10_000;
const MAX_CANCEL_FEE_BPS: u32 = 5_000;
const MIN_EXPIRY_SECS: u64 = 10 * 60;
const MAX_EXPIRY_SECS: u64 = 24 * 60 * 60;
const DAY_LEDGERS: u32 = 17_280;
/// How long a trip's record is kept after it was last touched (a trip lasts hours; the events are the lasting record, and a
/// record put away can be brought back). Longer costs rent on every trip.
const TRIP_TTL: u32 = 14 * DAY_LEDGERS;
const TRIP_BELOW: u32 = 7 * DAY_LEDGERS;
/// The contract itself, renewed by a lock when it has less than a week left.
const SELF_TTL: u32 = 30 * DAY_LEDGERS;
const SELF_BELOW: u32 = 7 * DAY_LEDGERS;

#[contract]
pub struct TripEscrow;

#[contractimpl]
impl TripEscrow {
    pub fn __constructor(
        env: Env,
        admin: Address,
        operator: Address,
        treasury: Address,
        token: Address,
        cancel_fee_bps: u32,
        expiry_secs: u64,
    ) {
        let rules = checked(&env, Rules { cancel_fee_bps, expiry_secs });
        // Two keys, so the backend's alone can never decide a frozen trip.
        if admin == operator {
            panic_with_error!(&env, Error::SameParty);
        }
        env.storage().instance().set(&Key::Config, &Config { admin, operator, treasury, token, rules, paused: false });
        // Its storage is paid for now, so no rider's trip is the one that renews it.
        env.storage().instance().extend_ttl(SELF_TTL, SELF_TTL);
    }

    /// The fare goes from the rider into the contract. Signed by the rider, and by Wheelers for this trip and driver.
    pub fn lock(env: Env, trip: BytesN<32>, rider: Address, driver: Address, amount: i128, commission: i128) {
        let config = config(&env);
        rider.require_auth();
        config.operator.require_auth();
        if config.paused {
            panic_with_error!(&env, Error::Paused);
        }
        if env.storage().persistent().has(&Key::Trip(trip.clone())) {
            panic_with_error!(&env, Error::AlreadyLocked);
        }
        // No balance of a Stellar asset is ever past an i64, so this never refuses a real fare.
        if amount <= 0 || amount > i64::MAX as i128 || commission < 0 || commission > amount {
            panic_with_error!(&env, Error::BadAmount);
        }
        let here = env.current_contract_address();
        if rider == driver || rider == here || driver == here {
            panic_with_error!(&env, Error::SameParty);
        }
        // Whoever may be paid can be: an account with no line for the token would leave the fare stuck here.
        let money = token::TokenClient::new(&env, &config.token);
        for who in [&rider, &driver, &config.treasury] {
            if !matches!(money.try_balance(who), Ok(Ok(_))) {
                panic_with_error!(&env, Error::CannotReceive);
            }
        }
        let now = env.ledger().timestamp();
        let expires_at = now + config.rules.expiry_secs;
        save(
            &env,
            &trip,
            &Trip {
                rider: rider.clone(),
                driver: driver.clone(),
                treasury: config.treasury,
                amount,
                commission,
                cancel_fee_bps: config.rules.cancel_fee_bps,
                locked_at: now,
                expires_at,
                state: State::Locked,
            },
        );
        env.storage().instance().extend_ttl(SELF_BELOW, SELF_TTL);
        money.transfer(&rider, &here, &amount);
        Locked { trip, rider, driver, amount, commission, expires_at }.publish(&env);
    }

    /// The driver is at the pickup: from now a rider who cancels leaves the driver the fee.
    pub fn arrive(env: Env, trip: BytesN<32>) {
        config(&env).operator.require_auth();
        let mut t = running(&env, &trip);
        only(&env, &t, &[State::Locked]);
        t.state = State::Arrived;
        save(&env, &trip, &t);
        Arrived { trip }.publish(&env);
    }

    /// The trip has started: nobody can cancel it any more, it is finished or it freezes.
    pub fn start(env: Env, trip: BytesN<32>) {
        config(&env).operator.require_auth();
        let mut t = running(&env, &trip);
        only(&env, &t, &[State::Locked, State::Arrived]);
        t.state = State::Started;
        save(&env, &trip, &t);
        Started { trip }.publish(&env);
    }

    /// The trip is over: the driver is paid, and Wheelers its commission. Signed by the driver and by Wheelers.
    pub fn release(env: Env, trip: BytesN<32>) {
        let config = config(&env);
        let mut t = running(&env, &trip);
        t.driver.require_auth();
        config.operator.require_auth();
        only(&env, &t, &[State::Started]);
        t.state = State::Released;
        save(&env, &trip, &t);
        let to_driver = t.amount - t.commission;
        pay(&env, &config.token, &t.driver, to_driver);
        pay(&env, &config.token, &t.treasury, t.commission);
        Released { trip, to_driver, to_treasury: t.commission }.publish(&env);
    }

    /// Before the driver arrives: all of it back. After: the fee to the driver, the rest back.
    pub fn cancel_by_rider(env: Env, trip: BytesN<32>) {
        let config = config(&env);
        let mut t = running(&env, &trip);
        t.rider.require_auth();
        only(&env, &t, &[State::Locked, State::Arrived]);
        let to_driver = if t.state == State::Arrived { share(&env, t.amount, t.cancel_fee_bps) } else { 0 };
        let to_rider = t.amount - to_driver;
        t.state = State::Cancelled;
        save(&env, &trip, &t);
        pay(&env, &config.token, &t.rider, to_rider);
        pay(&env, &config.token, &t.driver, to_driver);
        Cancelled { trip, by_rider: true, to_rider, to_driver }.publish(&env);
    }

    /// The driver cancels before the trip starts: all of it back to the rider.
    pub fn cancel_by_driver(env: Env, trip: BytesN<32>) {
        let config = config(&env);
        let mut t = running(&env, &trip);
        t.driver.require_auth();
        only(&env, &t, &[State::Locked, State::Arrived]);
        t.state = State::Cancelled;
        save(&env, &trip, &t);
        pay(&env, &config.token, &t.rider, t.amount);
        Cancelled { trip, by_rider: false, to_rider: t.amount, to_driver: 0 }.publish(&env);
    }

    /// Not finished in time: frozen for the admin. Anyone may say so; only the clock decides.
    pub fn expire(env: Env, trip: BytesN<32>) {
        let mut t = read(&env, &trip);
        only(&env, &t, &[State::Locked, State::Arrived, State::Started]);
        if env.ledger().timestamp() < t.expires_at {
            panic_with_error!(&env, Error::NotExpired);
        }
        t.state = State::Frozen;
        save(&env, &trip, &t);
        Frozen { trip, amount: t.amount }.publish(&env);
    }

    /// A frozen trip: the rider refunded or the driver paid, as it would have been. The admin, and nowhere else.
    pub fn resolve(env: Env, trip: BytesN<32>, outcome: Outcome) {
        let config = config(&env);
        config.admin.require_auth();
        let mut t = read(&env, &trip);
        only(&env, &t, &[State::Frozen]);
        t.state = State::Resolved;
        save(&env, &trip, &t);
        match outcome {
            Outcome::RefundRider => pay(&env, &config.token, &t.rider, t.amount),
            Outcome::PayDriver => {
                pay(&env, &config.token, &t.driver, t.amount - t.commission);
                pay(&env, &config.token, &t.treasury, t.commission);
            }
        }
        Resolved { trip, outcome }.publish(&env);
    }

    pub fn set_rules(env: Env, cancel_fee_bps: u32, expiry_secs: u64) {
        let mut c = config(&env);
        c.admin.require_auth();
        c.rules = checked(&env, Rules { cancel_fee_bps, expiry_secs });
        env.storage().instance().set(&Key::Config, &c);
    }

    pub fn set_paused(env: Env, paused: bool) {
        let mut c = config(&env);
        c.admin.require_auth();
        c.paused = paused;
        env.storage().instance().set(&Key::Config, &c);
    }

    /// A new backend key.
    pub fn set_operator(env: Env, operator: Address) {
        let mut c = config(&env);
        c.admin.require_auth();
        if operator == c.admin {
            panic_with_error!(&env, Error::SameParty);
        }
        c.operator = operator;
        env.storage().instance().set(&Key::Config, &c);
    }

    pub fn trip(env: Env, trip: BytesN<32>) -> Option<Trip> {
        env.storage().persistent().get(&Key::Trip(trip))
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }
}

fn checked(env: &Env, rules: Rules) -> Rules {
    if rules.cancel_fee_bps > MAX_CANCEL_FEE_BPS || rules.expiry_secs < MIN_EXPIRY_SECS || rules.expiry_secs > MAX_EXPIRY_SECS {
        panic_with_error!(env, Error::BadRules);
    }
    rules
}

fn config(env: &Env) -> Config {
    // Written by the constructor, so always there.
    env.storage().instance().get(&Key::Config).unwrap()
}

fn read(env: &Env, trip: &BytesN<32>) -> Trip {
    match env.storage().persistent().get(&Key::Trip(trip.clone())) {
        Some(t) => t,
        None => panic_with_error!(env, Error::NoSuchTrip),
    }
}

/// A trip whose time is not up. Past it, only `expire` (and then `resolve`) moves it.
fn running(env: &Env, trip: &BytesN<32>) -> Trip {
    let t = read(env, trip);
    if env.ledger().timestamp() >= t.expires_at && matches!(t.state, State::Locked | State::Arrived | State::Started) {
        panic_with_error!(env, Error::Expired);
    }
    t
}

fn only(env: &Env, t: &Trip, states: &[State]) {
    if !states.contains(&t.state) {
        panic_with_error!(env, Error::WrongState);
    }
}

fn save(env: &Env, trip: &BytesN<32>, t: &Trip) {
    let key = Key::Trip(trip.clone());
    let store = env.storage().persistent();
    store.set(&key, t);
    store.extend_ttl(&key, TRIP_BELOW, TRIP_TTL);
}

/// `bps` of `amount`, rounded down: the rest stays the rider's.
fn share(env: &Env, amount: i128, bps: u32) -> i128 {
    match amount.checked_mul(bps as i128) {
        Some(x) => x / BPS,
        None => panic_with_error!(env, Error::BadAmount),
    }
}

fn pay(env: &Env, token: &Address, to: &Address, amount: i128) {
    if amount > 0 {
        token::TokenClient::new(env, token).transfer(&env.current_contract_address(), to, &amount);
    }
}

#[cfg(test)]
mod test;
