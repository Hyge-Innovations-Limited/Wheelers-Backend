#![no_std]
//! Wheelers driver reputation (Stellar Testnet).
//!
//! A driver's completed trips and ratings, where anyone can check them. It moves no money, and the contracts that do
//! never call it: it asks them.
//!
//!   record   anyone: a trip is counted once the escrow has released its fare, and only then
//!   rate     that trip's rider: 1 to 5 stars, once
//!
//! A trip counts for the driver who drove it: where the escrow's payee is the split contract, the split contract says who.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address, BytesN,
    ContractExecutable, Env,
};

/// The escrow and the split contract as they are on chain.
pub mod escrow {
    soroban_sdk::contractimport!(file = "../wasm/trip_escrow.wasm");
}
pub mod split {
    soroban_sdk::contractimport!(file = "../wasm/trip_split.wasm");
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NoSuchTrip = 1,
    NotReleased = 2,
    BadStars = 3,
    AlreadyRated = 4,
}

/// A driver's record. The rating shown is `stars / ratings`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Stats {
    /// Trips whose fare the escrow released.
    pub trips: u32,
    /// How many of them their rider rated.
    pub ratings: u32,
    /// The stars of those ratings, added up.
    pub stars: u32,
}

/// A counted trip.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Mark {
    pub driver: Address,
    pub rider: Address,
    /// 0: not rated.
    pub stars: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// Upgrades this contract. Nothing else: no rating or count can be set by anyone.
    pub admin: Address,
    pub escrow: Address,
    pub split: Address,
    /// 1 at deploy, one more on every upgrade.
    pub version: u32,
}

#[contracttype]
enum Key {
    Config,
    Driver(Address),
    Trip(BytesN<32>),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Recorded {
    #[topic]
    pub driver: Address,
    pub trip: BytesN<32>,
    pub trips: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rated {
    #[topic]
    pub driver: Address,
    pub trip: BytesN<32>,
    pub stars: u32,
    /// The driver's totals after this rating.
    pub ratings: u32,
    pub total_stars: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Upgraded {
    pub wasm_hash: BytesN<32>,
    pub version: u32,
}

const DAY_LEDGERS: u32 = 17_280;
/// Renewed whenever written. A record put away is brought back, never read as "no record": a trip stays counted and
/// rated once, however long ago.
const KEEP_TTL: u32 = 30 * DAY_LEDGERS;
const KEEP_BELOW: u32 = 7 * DAY_LEDGERS;

#[contract]
pub struct DriverReputation;

#[contractimpl]
impl DriverReputation {
    pub fn __constructor(env: Env, admin: Address, escrow: Address, split: Address) {
        env.storage().instance().set(&Key::Config, &Config { admin, escrow, split, version: 1 });
        env.storage().instance().extend_ttl(KEEP_TTL, KEEP_TTL);
    }

    /// Counts a trip for its driver. Anyone may ask: the escrow decides, and a trip already counted is left as it is.
    pub fn record(env: Env, trip: BytesN<32>) {
        mark(&env, &trip);
    }

    /// The rider's rating of a trip whose fare was released: 1 to 5, once. Counts the trip if nobody had.
    pub fn rate(env: Env, trip: BytesN<32>, stars: u32) {
        if !(1..=5).contains(&stars) {
            panic_with_error!(&env, Error::BadStars);
        }
        let mut m = mark(&env, &trip);
        m.rider.require_auth();
        if m.stars != 0 {
            panic_with_error!(&env, Error::AlreadyRated);
        }
        m.stars = stars;
        keep(&env, &Key::Trip(trip.clone()), &m);
        let mut s = stats(&env, &m.driver);
        s.ratings += 1;
        s.stars += stars;
        keep(&env, &Key::Driver(m.driver.clone()), &s);
        Rated { driver: m.driver, trip, stars, ratings: s.ratings, total_stars: s.stars }.publish(&env);
    }

    /// New code at the same address. The admin only; what is stored stays.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        let mut cfg = config(&env);
        cfg.admin.require_auth();
        cfg.version += 1;
        env.storage().instance().set(&Key::Config, &cfg);
        env.storage().instance().extend_ttl(KEEP_BELOW, KEEP_TTL);
        env.deployer().update_current_contract(ContractExecutable::Wasm(new_wasm_hash.clone()));
        Upgraded { wasm_hash: new_wasm_hash, version: cfg.version }.publish(&env);
    }

    /// A driver nobody has recorded: all zeros.
    pub fn driver(env: Env, driver: Address) -> Stats {
        stats(&env, &driver)
    }

    pub fn trip(env: Env, trip: BytesN<32>) -> Option<Mark> {
        env.storage().persistent().get(&Key::Trip(trip))
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }
}

fn config(env: &Env) -> Config {
    // Written by the constructor, so always there.
    env.storage().instance().get(&Key::Config).unwrap()
}

fn stats(env: &Env, driver: &Address) -> Stats {
    env.storage().persistent().get(&Key::Driver(driver.clone())).unwrap_or(Stats { trips: 0, ratings: 0, stars: 0 })
}

fn keep<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &Key, value: &V) {
    let store = env.storage().persistent();
    store.set(key, value);
    store.extend_ttl(key, KEEP_BELOW, KEEP_TTL);
}

/// The trip's mark: read, or made now if the escrow says its fare was released.
fn mark(env: &Env, trip: &BytesN<32>) -> Mark {
    let key = Key::Trip(trip.clone());
    if let Some(m) = env.storage().persistent().get::<Key, Mark>(&key) {
        return m;
    }
    let cfg = config(env);
    let there = match escrow::Client::new(env, &cfg.escrow).trip(trip) {
        Some(t) => t,
        None => panic_with_error!(env, Error::NoSuchTrip),
    };
    if there.state != escrow::State::Released {
        panic_with_error!(env, Error::NotReleased);
    }
    // Paid through the split contract: the driver is whoever it locked the trip for.
    let driver = if there.driver == cfg.split {
        match split::Client::new(env, &cfg.split).trip(trip) {
            Some(t) => t.driver,
            None => panic_with_error!(env, Error::NoSuchTrip),
        }
    } else {
        there.driver
    };
    let m = Mark { driver: driver.clone(), rider: there.rider, stars: 0 };
    keep(env, &key, &m);
    let mut s = stats(env, &driver);
    s.trips += 1;
    keep(env, &Key::Driver(driver.clone()), &s);
    env.storage().instance().extend_ttl(KEEP_BELOW, KEEP_TTL);
    Recorded { driver, trip: trip.clone(), trips: s.trips }.publish(env);
    m
}

#[cfg(test)]
mod test;
