#![no_std]
//! Wheelers trip split (Stellar Testnet).
//!
//! Stands in the driver's place in the trip escrow, so that what the escrow pays "the driver" is shared, in the same
//! transaction, between the driver, their fleet owner and their agent. Wheelers' commission is the escrow's business and
//! is never touched here.
//!
//!   set_split   a driver's shares, signed by the driver and the admin; a trip keeps the shares it was locked with
//!   lock        the fare into the escrow, this contract as its payee
//!   release     the escrow pays Wheelers and this contract; this contract pays the fleet owner, the agent, the driver
//!   cancel / resolve   through the escrow; whatever reaches this contract leaves it at once
//!
//! It holds nothing between transactions. The escrow's arrive, start and expire are called on the escrow itself.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token, Address, BytesN,
    ContractExecutable, Env,
};

/// The escrow as it is on chain: the very code this contract calls.
pub mod escrow {
    soroban_sdk::contractimport!(file = "../wasm/trip_escrow.wasm");
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    AlreadyLocked = 1,
    NoSuchTrip = 2,
    BadSplit = 3,
    WrongState = 4,
    CannotReceive = 5,
    SameParty = 6,
    BadAmount = 7,
}

/// Who shares what the escrow pays the driver, in basis points that add up to 10,000.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Split {
    pub driver_bps: u32,
    pub fleet: Option<Address>,
    pub fleet_bps: u32,
    pub agent: Option<Address>,
    pub agent_bps: u32,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum State {
    /// Locked in the escrow, not ended here.
    Open = 0,
    /// Released: shared out.
    Paid = 1,
    Cancelled = 2,
    Resolved = 3,
}

/// One trip. The driver and the shares are written at lock and never change.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Trip {
    pub rider: Address,
    pub driver: Address,
    pub split: Split,
    pub amount: i128,
    pub commission: i128,
    pub state: State,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// Sets a driver's shares (with the driver), settles stray money, and upgrades this contract.
    pub admin: Address,
    pub escrow: Address,
    pub token: Address,
    /// 1 at deploy, one more on every upgrade.
    pub version: u32,
}

#[contracttype]
enum Key {
    Config,
    Split(Address),
    Trip(BytesN<32>),
}

/* ── events ── */

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SplitSet {
    #[topic]
    pub driver: Address,
    pub driver_bps: u32,
    pub fleet: Option<Address>,
    pub fleet_bps: u32,
    pub agent: Option<Address>,
    pub agent_bps: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Locked {
    #[topic]
    pub trip: BytesN<32>,
    pub rider: Address,
    pub driver: Address,
    pub driver_bps: u32,
    pub fleet: Option<Address>,
    pub fleet_bps: u32,
    pub agent: Option<Address>,
    pub agent_bps: u32,
}

/// What the escrow paid for the driver, shared out. `to_treasury` is what the escrow paid Wheelers in the same call.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Shared {
    #[topic]
    pub trip: BytesN<32>,
    pub driver: Address,
    pub to_driver: i128,
    pub to_fleet: i128,
    pub to_agent: i128,
    pub to_treasury: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Cancelled {
    #[topic]
    pub trip: BytesN<32>,
    pub by_rider: bool,
    /// The cancellation fee: the driver's alone.
    pub to_driver: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Resolved {
    #[topic]
    pub trip: BytesN<32>,
    pub paid: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rescued {
    #[topic]
    pub trip: BytesN<32>,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Upgraded {
    pub wasm_hash: BytesN<32>,
    pub version: u32,
}

const BPS: u32 = 10_000;
const DAY_LEDGERS: u32 = 17_280;
/// A trip's record, as long as the escrow keeps its own.
const TRIP_TTL: u32 = 14 * DAY_LEDGERS;
const TRIP_BELOW: u32 = 7 * DAY_LEDGERS;
/// A driver's shares, renewed whenever they are used. A record put away is brought back, never read as "no shares".
const SPLIT_TTL: u32 = 30 * DAY_LEDGERS;
const SPLIT_BELOW: u32 = 7 * DAY_LEDGERS;
const SELF_TTL: u32 = 30 * DAY_LEDGERS;
const SELF_BELOW: u32 = 7 * DAY_LEDGERS;

#[contract]
pub struct TripSplit;

#[contractimpl]
impl TripSplit {
    /// The token is the escrow's own, so the two can never disagree about what a fare is paid in.
    pub fn __constructor(env: Env, admin: Address, escrow: Address) {
        let token = escrow::Client::new(&env, &escrow).config().token;
        env.storage().instance().set(&Key::Config, &Config { admin, escrow, token, version: 1 });
        env.storage().instance().extend_ttl(SELF_TTL, SELF_TTL);
    }

    /// A driver's shares, for trips locked from now on. Signed by the driver and the admin. All of it to the driver
    /// (10,000, nobody else) takes the driver off the register.
    pub fn set_split(env: Env, driver: Address, driver_bps: u32, fleet: Option<Address>, fleet_bps: u32, agent: Option<Address>, agent_bps: u32) {
        let cfg = config(&env);
        cfg.admin.require_auth();
        driver.require_auth();
        let split = Split { driver_bps, fleet, fleet_bps, agent, agent_bps };
        check_split(&env, &cfg, &driver, &split);
        let money = token::TokenClient::new(&env, &cfg.token);
        for who in [&split.fleet, &split.agent].into_iter().flatten() {
            can_receive(&env, &money, who);
        }
        let key = Key::Split(driver.clone());
        if split.fleet.is_none() && split.agent.is_none() {
            env.storage().persistent().remove(&key);
        } else {
            env.storage().persistent().set(&key, &split);
            env.storage().persistent().extend_ttl(&key, SPLIT_TTL, SPLIT_TTL);
        }
        env.storage().instance().extend_ttl(SELF_BELOW, SELF_TTL);
        SplitSet { driver, driver_bps: split.driver_bps, fleet: split.fleet, fleet_bps: split.fleet_bps, agent: split.agent, agent_bps: split.agent_bps }
            .publish(&env);
    }

    /// The fare goes from the rider into the escrow, this contract as its payee. Signed by the rider (for this driver and
    /// this fare) and by Wheelers.
    pub fn lock(env: Env, trip: BytesN<32>, rider: Address, driver: Address, amount: i128, commission: i128) {
        let cfg = config(&env);
        let escrow = escrow::Client::new(&env, &cfg.escrow);
        rider.require_auth();
        escrow.config().operator.require_auth();
        if env.storage().persistent().has(&Key::Trip(trip.clone())) {
            panic_with_error!(&env, Error::AlreadyLocked);
        }
        let here = env.current_contract_address();
        if driver == rider || driver == here || driver == cfg.escrow {
            panic_with_error!(&env, Error::SameParty);
        }
        let split = split_of(&env, &driver);
        // Whoever may be paid can be: one who cannot would stop the release for all of them.
        let money = token::TokenClient::new(&env, &cfg.token);
        can_receive(&env, &money, &driver);
        for who in [&split.fleet, &split.agent].into_iter().flatten() {
            can_receive(&env, &money, who);
        }
        save(&env, &trip, &Trip { rider: rider.clone(), driver: driver.clone(), split: split.clone(), amount, commission, state: State::Open });
        env.storage().instance().extend_ttl(SELF_BELOW, SELF_TTL);
        // The escrow checks the amounts and takes the fare.
        escrow.lock(&trip, &rider, &here, &amount, &commission);
        Locked { trip, rider, driver, driver_bps: split.driver_bps, fleet: split.fleet, fleet_bps: split.fleet_bps, agent: split.agent, agent_bps: split.agent_bps }
            .publish(&env);
    }

    /// The trip is over. The escrow pays Wheelers its commission and this contract the rest, which goes on at once to the
    /// fleet owner, the agent and the driver. Signed by the driver and by Wheelers.
    pub fn release(env: Env, trip: BytesN<32>) {
        let cfg = config(&env);
        let escrow = escrow::Client::new(&env, &cfg.escrow);
        let mut t = open(&env, &trip);
        t.driver.require_auth();
        escrow.config().operator.require_auth();
        t.state = State::Paid;
        save(&env, &trip, &t);
        let got = received(&env, &cfg, || escrow.release(&trip));
        share_out(&env, &cfg, &trip, &t, got, t.commission);
    }

    /// The rider cancels. A cancellation fee, if the driver had arrived, is the driver's alone.
    pub fn cancel_by_rider(env: Env, trip: BytesN<32>) {
        let cfg = config(&env);
        let escrow = escrow::Client::new(&env, &cfg.escrow);
        let mut t = open(&env, &trip);
        t.rider.require_auth();
        t.state = State::Cancelled;
        save(&env, &trip, &t);
        let fee = received(&env, &cfg, || escrow.cancel_by_rider(&trip));
        pay(&env, &cfg.token, &t.driver, fee);
        Cancelled { trip, by_rider: true, to_driver: fee }.publish(&env);
    }

    /// The driver cancels before the trip starts: the escrow sends all of it back to the rider.
    pub fn cancel_by_driver(env: Env, trip: BytesN<32>) {
        let cfg = config(&env);
        let escrow = escrow::Client::new(&env, &cfg.escrow);
        let mut t = open(&env, &trip);
        t.driver.require_auth();
        t.state = State::Cancelled;
        save(&env, &trip, &t);
        let got = received(&env, &cfg, || escrow.cancel_by_driver(&trip));
        pay(&env, &cfg.token, &t.driver, got);
        Cancelled { trip, by_rider: false, to_driver: got }.publish(&env);
    }

    /// A frozen trip, decided by the escrow's admin. A fare paid out is shared as a release would be.
    pub fn resolve(env: Env, trip: BytesN<32>, outcome: escrow::Outcome) {
        let cfg = config(&env);
        let escrow = escrow::Client::new(&env, &cfg.escrow);
        let mut t = open(&env, &trip);
        escrow.config().admin.require_auth();
        t.state = State::Resolved;
        save(&env, &trip, &t);
        let paid = matches!(outcome, escrow::Outcome::PayDriver);
        let got = received(&env, &cfg, || escrow.resolve(&trip, &outcome));
        if paid {
            share_out(&env, &cfg, &trip, &t, got, t.commission);
        }
        Resolved { trip, paid }.publish(&env);
    }

    /// A trip ended on the escrow itself (a rider cancelling there, or its admin resolving there), so what it paid for
    /// the driver is lying here. The admin says how much; it can only go to that trip's own people, never more than
    /// that ending could have paid, and once. Zero only closes the record.
    ///
    /// What this cannot check: the escrow does not keep whether a cancelled trip's driver had arrived, so between two
    /// trips both ended behind this contract the admin's word decides whose fee the money was. Wheelers' backend never
    /// ends a trip on the escrow itself; this is the way out if someone does.
    pub fn rescue(env: Env, trip: BytesN<32>, amount: i128) {
        let cfg = config(&env);
        cfg.admin.require_auth();
        let mut t = open(&env, &trip);
        let there = match escrow::Client::new(&env, &cfg.escrow).trip(&trip) {
            Some(x) => x,
            None => panic_with_error!(&env, Error::NoSuchTrip),
        };
        let cancelled = match there.state {
            escrow::State::Cancelled => true,
            escrow::State::Resolved => false,
            _ => panic_with_error!(&env, Error::WrongState),
        };
        let most = if cancelled { share(&env, there.amount, there.cancel_fee_bps) } else { there.amount - there.commission };
        let held = token::TokenClient::new(&env, &cfg.token).balance(&env.current_contract_address());
        if amount < 0 || amount > most || amount > held {
            panic_with_error!(&env, Error::BadAmount);
        }
        t.state = if cancelled { State::Cancelled } else { State::Resolved };
        save(&env, &trip, &t);
        if cancelled {
            pay(&env, &cfg.token, &t.driver, amount);
            Cancelled { trip: trip.clone(), by_rider: true, to_driver: amount }.publish(&env);
        } else {
            if amount > 0 {
                share_out(&env, &cfg, &trip, &t, amount, there.commission);
            }
            Resolved { trip: trip.clone(), paid: amount > 0 }.publish(&env);
        }
        Rescued { trip, amount }.publish(&env);
    }

    /// New code at the same address. The admin only; what is stored stays.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        let mut cfg = config(&env);
        cfg.admin.require_auth();
        cfg.version += 1;
        env.storage().instance().set(&Key::Config, &cfg);
        env.storage().instance().extend_ttl(SELF_BELOW, SELF_TTL);
        env.deployer().update_current_contract(ContractExecutable::Wasm(new_wasm_hash.clone()));
        Upgraded { wasm_hash: new_wasm_hash, version: cfg.version }.publish(&env);
    }

    pub fn trip(env: Env, trip: BytesN<32>) -> Option<Trip> {
        env.storage().persistent().get(&Key::Trip(trip))
    }

    /// A driver's shares as a trip locked now would take them.
    pub fn split(env: Env, driver: Address) -> Split {
        split_of(&env, &driver)
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }
}

fn config(env: &Env) -> Config {
    // Written by the constructor, so always there.
    env.storage().instance().get(&Key::Config).unwrap()
}

fn split_of(env: &Env, driver: &Address) -> Split {
    let key = Key::Split(driver.clone());
    let store = env.storage().persistent();
    match store.get::<Key, Split>(&key) {
        Some(s) => {
            store.extend_ttl(&key, SPLIT_BELOW, SPLIT_TTL);
            s
        }
        None => Split { driver_bps: BPS, fleet: None, fleet_bps: 0, agent: None, agent_bps: 0 },
    }
}

fn check_split(env: &Env, cfg: &Config, driver: &Address, s: &Split) {
    let here = env.current_contract_address();
    let whole = s.driver_bps <= BPS && s.fleet_bps <= BPS && s.agent_bps <= BPS && s.driver_bps + s.fleet_bps + s.agent_bps == BPS;
    // A share with nobody to take it, or somebody with no share, is a mistake.
    let named = s.fleet.is_some() == (s.fleet_bps > 0) && s.agent.is_some() == (s.agent_bps > 0);
    if !whole || !named {
        panic_with_error!(env, Error::BadSplit);
    }
    for who in [&s.fleet, &s.agent].into_iter().flatten() {
        if who == driver || *who == here || *who == cfg.escrow {
            panic_with_error!(env, Error::SameParty);
        }
    }
    if s.fleet.is_some() && s.fleet == s.agent {
        panic_with_error!(env, Error::SameParty);
    }
}

fn can_receive(env: &Env, money: &token::TokenClient, who: &Address) {
    if !matches!(money.try_balance(who), Ok(Ok(_))) {
        panic_with_error!(env, Error::CannotReceive);
    }
}

/// A trip not yet ended here.
fn open(env: &Env, trip: &BytesN<32>) -> Trip {
    let t: Trip = match env.storage().persistent().get(&Key::Trip(trip.clone())) {
        Some(t) => t,
        None => panic_with_error!(env, Error::NoSuchTrip),
    };
    if t.state != State::Open {
        panic_with_error!(env, Error::WrongState);
    }
    t
}

fn save(env: &Env, trip: &BytesN<32>, t: &Trip) {
    let key = Key::Trip(trip.clone());
    let store = env.storage().persistent();
    store.set(&key, t);
    store.extend_ttl(&key, TRIP_BELOW, TRIP_TTL);
}

/// What a call on the escrow sent here: counted, never assumed, so nothing of it can stay behind.
fn received(env: &Env, cfg: &Config, call: impl FnOnce()) -> i128 {
    let money = token::TokenClient::new(env, &cfg.token);
    let here = env.current_contract_address();
    let before = money.balance(&here);
    call();
    money.balance(&here) - before
}

/// The fleet owner's and the agent's shares rounded down; everything else, the rounding too, is the driver's.
fn share_out(env: &Env, cfg: &Config, trip: &BytesN<32>, t: &Trip, amount: i128, to_treasury: i128) {
    let to_fleet = if t.split.fleet.is_some() { share(env, amount, t.split.fleet_bps) } else { 0 };
    let to_agent = if t.split.agent.is_some() { share(env, amount, t.split.agent_bps) } else { 0 };
    let to_driver = amount - to_fleet - to_agent;
    if let Some(fleet) = &t.split.fleet {
        pay(env, &cfg.token, fleet, to_fleet);
    }
    if let Some(agent) = &t.split.agent {
        pay(env, &cfg.token, agent, to_agent);
    }
    pay(env, &cfg.token, &t.driver, to_driver);
    Shared { trip: trip.clone(), driver: t.driver.clone(), to_driver, to_fleet, to_agent, to_treasury }.publish(env);
}

fn share(env: &Env, amount: i128, bps: u32) -> i128 {
    match amount.checked_mul(bps as i128) {
        Some(x) => x / BPS as i128,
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
