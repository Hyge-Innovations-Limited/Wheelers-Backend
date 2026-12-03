extern crate std;

use crate::{escrow, Error, State, TripSplit, TripSplitClient};
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, IntoVal, Val, Vec,
};

const USDC: i128 = 10_000_000;
/// A tenth of a USDC: what the purses below are counted in.
const DIME: i128 = USDC / 10;
const HOUR: u64 = 3600;
const START: u64 = 1_796_000_000;
/// This contract as built (`stellar contract build`, kept in wasm/): what an upgrade puts in place.
const BUILT: &[u8] = include_bytes!("../../wasm/trip_split.wasm");

/// The escrow here is the code that is on chain (wasm/trip_escrow.wasm), not a stand-in.
struct World {
    env: Env,
    token: Address,
    escrow: Address,
    id: Address,
    admin: Address,
    operator: Address,
    treasury: Address,
    rider: Address,
    driver: Address,
    fleet: Address,
    agent: Address,
}

impl World {
    fn new() -> World {
        let env = Env::default();
        env.ledger().set_timestamp(START);
        let token = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
        let [admin, operator, treasury, rider, driver, fleet, agent] = [(); 7].map(|_| Address::generate(&env));
        let escrow = env.register(escrow::WASM, (&admin, &operator, &treasury, &token, 2_000u32, 3 * HOUR));
        let id = env.register(TripSplit, (&admin, &escrow));
        let w = World { env, token, escrow, id, admin, operator, treasury, rider, driver, fleet, agent };
        // Strict: a signature is only ever asked of someone who signed the call itself.
        w.env.mock_all_auths();
        StellarAssetClient::new(&w.env, &w.token).mint(&w.rider, &(1_000 * USDC));
        w
    }
    fn c(&self) -> TripSplitClient<'_> {
        TripSplitClient::new(&self.env, &self.id)
    }
    fn e(&self) -> escrow::Client<'_> {
        escrow::Client::new(&self.env, &self.escrow)
    }
    fn trip(&self, n: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[n; 32])
    }
    /// The driver's shares: 0 is nobody.
    fn link(&self, fleet_bps: u32, agent_bps: u32) {
        let fleet = if fleet_bps > 0 { Some(self.fleet.clone()) } else { None };
        let agent = if agent_bps > 0 { Some(self.agent.clone()) } else { None };
        self.c().set_split(&self.driver, &(10_000 - fleet_bps - agent_bps), &fleet, &fleet_bps, &agent, &agent_bps);
    }
    /// 10 USDC, 2 of it Wheelers'.
    fn lock(&self, n: u8) -> BytesN<32> {
        let t = self.trip(n);
        self.c().lock(&t, &self.rider, &self.driver, &(10 * USDC), &(2 * USDC));
        t
    }
    fn started(&self, n: u8) -> BytesN<32> {
        let t = self.lock(n);
        self.e().arrive(&t);
        self.e().start(&t);
        t
    }
    fn at(&self, seconds: u64) {
        self.env.ledger().set_timestamp(START + seconds);
    }
    fn has(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(who)
    }
    /// rider, driver, fleet owner, agent, Wheelers, the escrow, this contract: in tenths of a USDC
    fn purses(&self) -> [i128; 7] {
        [&self.rider, &self.driver, &self.fleet, &self.agent, &self.treasury, &self.escrow, &self.id].map(|a| self.has(a) / DIME)
    }
    fn state(&self, t: &BytesN<32>) -> State {
        self.c().trip(t).unwrap().state
    }
    fn there(&self, t: &BytesN<32>) -> escrow::State {
        self.e().trip(t).unwrap().state
    }
    /// Only `who` sign, and only this call on this contract (nothing beneath it).
    fn only_signed_by(&self, who: &[&Address], f: &str, args: Vec<Val>) {
        let invoke = MockAuthInvoke { contract: &self.id, fn_name: f, args, sub_invokes: &[] };
        let auths: std::vec::Vec<MockAuth> = who.iter().map(|a| MockAuth { address: a, invoke: &invoke }).collect();
        self.env.mock_auths(&auths);
    }
    /// `who` sign this call and the same call on the escrow beneath it.
    fn signed_through(&self, who: &[&Address], f: &str, args: Vec<Val>, beneath: Vec<Val>) {
        let below = [MockAuthInvoke { contract: &self.escrow, fn_name: f, args: beneath, sub_invokes: &[] }];
        let invoke = MockAuthInvoke { contract: &self.id, fn_name: f, args, sub_invokes: &below };
        let auths: std::vec::Vec<MockAuth> = who.iter().map(|a| MockAuth { address: a, invoke: &invoke }).collect();
        self.env.mock_auths(&auths);
    }
}

macro_rules! says {
    ($call:expr, $error:expr) => {
        match $call {
            Err(Ok(e)) => assert_eq!(e, $error.into()),
            _ => panic!("not refused as {:?}", $error),
        }
    };
}

/* ── the design itself: one release, two contracts, four payments ── */

#[test]
fn one_release_pays_the_driver_the_fleet_owner_the_agent_and_wheelers() {
    let w = World::new();
    w.link(2_000, 500);
    let t = w.started(1);
    assert_eq!(w.purses(), [9900, 0, 0, 0, 0, 100, 0], "the fare is in the escrow, none of it here");
    assert_eq!(w.e().trip(&t).unwrap().driver, w.id, "the escrow's payee is this contract");
    w.c().release(&t);
    // 10 USDC: 2 to Wheelers; of the 8 left, 20% to the fleet owner, 5% to the agent, the rest to the driver.
    assert_eq!(w.purses(), [9900, 60, 16, 4, 20, 0, 0]);
    assert_eq!(w.there(&t), escrow::State::Released);
    assert_eq!(w.state(&t), State::Paid);
}

#[test]
fn the_signatures_a_lock_and_a_release_need_through_both_contracts() {
    let w = World::new();
    w.link(2_000, 500);
    let t = w.trip(1);
    let here: Vec<Val> = (&t, &w.rider, &w.driver, 10 * USDC, 2 * USDC).into_val(&w.env);
    let there: Vec<Val> = (&t, &w.rider, &w.id, 10 * USDC, 2 * USDC).into_val(&w.env);
    let moved: Vec<Val> = (&w.rider, &w.escrow, 10 * USDC).into_val(&w.env);
    let transfer = [MockAuthInvoke { contract: &w.token, fn_name: "transfer", args: moved, sub_invokes: &[] }];
    let below_rider = [MockAuthInvoke { contract: &w.escrow, fn_name: "lock", args: there.clone(), sub_invokes: &transfer }];
    let below = [MockAuthInvoke { contract: &w.escrow, fn_name: "lock", args: there, sub_invokes: &[] }];
    let whole = MockAuthInvoke { contract: &w.id, fn_name: "lock", args: here.clone(), sub_invokes: &below_rider };
    let wheelers = MockAuthInvoke { contract: &w.id, fn_name: "lock", args: here.clone(), sub_invokes: &below };
    let top_only = MockAuthInvoke { contract: &w.id, fn_name: "lock", args: here, sub_invokes: &[] };
    let rider = MockAuth { address: &w.rider, invoke: &whole };
    let operator = MockAuth { address: &w.operator, invoke: &wheelers };
    let lock = || w.c().try_lock(&t, &w.rider, &w.driver, &(10 * USDC), &(2 * USDC));
    for signers in [
        &[rider.clone()][..],
        &[operator.clone()],
        &[rider.clone(), MockAuth { address: &w.admin, invoke: &wheelers }],
        &[MockAuth { address: &w.driver, invoke: &whole }, operator.clone()],
        // A yes to this call that does not reach the escrow beneath it is not enough.
        &[MockAuth { address: &w.rider, invoke: &top_only }, operator.clone()],
        &[rider.clone(), MockAuth { address: &w.operator, invoke: &top_only }],
        &[],
    ] {
        w.env.mock_auths(signers);
        assert!(lock().is_err());
    }
    // Signed for this driver and this fare, not another.
    w.env.mock_auths(&[rider.clone(), operator.clone()]);
    let other = Address::generate(&w.env);
    assert!(w.c().try_lock(&t, &w.rider, &other, &(10 * USDC), &(2 * USDC)).is_err());
    assert!(w.c().try_lock(&t, &w.rider, &w.driver, &(11 * USDC), &(2 * USDC)).is_err());
    w.env.mock_auths(&[rider, operator]);
    assert!(lock().is_ok());
    assert_eq!(w.has(&w.escrow), 10 * USDC);

    w.env.mock_all_auths();
    w.e().arrive(&t);
    w.e().start(&t);
    let args: Vec<Val> = (&t,).into_val(&w.env);
    let release = || w.c().try_release(&t);
    for who in [&[&w.driver][..], &[&w.operator], &[&w.rider, &w.operator], &[&w.driver, &w.admin], &[&w.fleet, &w.agent, &w.operator], &[]] {
        w.signed_through(who, "release", args.clone(), args.clone());
        assert!(release().is_err());
    }
    // Wheelers' yes has to reach the escrow.
    w.only_signed_by(&[&w.driver, &w.operator], "release", args.clone());
    assert!(release().is_err());
    w.signed_through(&[&w.driver, &w.operator], "release", args.clone(), args);
    assert!(release().is_ok());
    assert_eq!(w.purses(), [9900, 60, 16, 4, 20, 0, 0]);
}

#[test]
fn only_this_contract_can_release_or_driver_cancel_its_trips() {
    let w = World::new();
    let [a, b] = [w.started(1), w.lock(2)];
    // Everybody signs the escrow's own call. Its "driver" is this contract, which signs nothing: it can only call.
    for (f, t) in [("release", &a), ("cancel_by_driver", &b)] {
        let invoke = MockAuthInvoke { contract: &w.escrow, fn_name: f, args: (t,).into_val(&w.env), sub_invokes: &[] };
        let all = [&w.rider, &w.driver, &w.operator, &w.admin, &w.fleet, &w.agent, &w.treasury];
        let auths: std::vec::Vec<MockAuth> = all.iter().map(|x| MockAuth { address: x, invoke: &invoke }).collect();
        w.env.mock_auths(&auths);
        assert!(if f == "release" { w.e().try_release(t).is_err() } else { w.e().try_cancel_by_driver(t).is_err() });
    }
    assert_eq!(w.purses(), [9800, 0, 0, 0, 0, 200, 0]);
}

/* ── shares ── */

#[test]
fn a_driver_with_nobody_gets_everything_but_the_commission() {
    let w = World::new();
    let t = w.started(1);
    w.c().release(&t);
    assert_eq!(w.purses(), [9900, 80, 0, 0, 20, 0, 0]);
    let s = w.c().split(&w.driver);
    assert_eq!((s.driver_bps, s.fleet, s.agent), (10_000, None, None));
}

#[test]
fn a_fleet_owner_alone_or_an_agent_alone() {
    for (fleet, agent, want) in [(2_500, 0, [9900, 60, 20, 0, 20, 0, 0]), (0, 1_000, [9900, 72, 0, 8, 20, 0, 0])] {
        let w = World::new();
        w.link(fleet, agent);
        let t = w.started(1);
        w.c().release(&t);
        assert_eq!(w.purses(), want);
    }
}

#[test]
fn shares_round_down_and_the_driver_keeps_the_remainder() {
    let w = World::new();
    w.link(3_333, 3_333);
    for (n, amount, commission, fleet, agent, driver) in [(1u8, 10i128, 0i128, 3i128, 3i128, 4i128), (2, 1, 0, 0, 0, 1), (3, 7, 4, 0, 0, 3), (4, 100_003, 3, 33_330, 33_330, 33_340)] {
        let t = w.trip(n);
        let before = [w.has(&w.fleet), w.has(&w.agent), w.has(&w.driver), w.has(&w.treasury)];
        w.c().lock(&t, &w.rider, &w.driver, &amount, &commission);
        w.e().start(&t);
        w.c().release(&t);
        assert_eq!([w.has(&w.fleet) - before[0], w.has(&w.agent) - before[1], w.has(&w.driver) - before[2], w.has(&w.treasury) - before[3]], [fleet, agent, driver, commission]);
        assert_eq!(w.has(&w.id), 0, "nothing of it stays here");
        assert_eq!(w.has(&w.escrow), 0);
    }
}

#[test]
fn new_shares_are_for_new_trips_only() {
    let w = World::new();
    w.link(2_000, 500);
    let a = w.started(1);
    w.link(5_000, 0);
    let b = w.started(2);
    w.link(0, 0);
    let c = w.started(3);
    w.c().release(&a);
    assert_eq!(w.purses(), [9700, 60, 16, 4, 20, 200, 0], "locked at 20% and 5%");
    w.c().release(&b);
    assert_eq!(w.purses(), [9700, 100, 56, 4, 40, 100, 0], "locked at a half");
    w.c().release(&c);
    assert_eq!(w.purses(), [9700, 180, 56, 4, 60, 0, 0], "locked with nobody");
}

#[test]
fn shares_that_do_not_add_up_or_name_nobody_are_refused() {
    let w = World::new();
    let (d, f, a) = (&w.driver, Some(w.fleet.clone()), Some(w.agent.clone()));
    let none: Option<Address> = None;
    for (driver_bps, fleet, fleet_bps, agent, agent_bps) in [
        (7_000, &f, 2_000, &a, 500),
        (8_000, &f, 2_000, &a, 500),
        (10_001, &none, 0, &none, 0),
        (0, &f, 10_001, &none, 0),
        (4_294_957_296, &f, 10_000, &a, 10_000),
        (8_000, &none, 2_000, &none, 0),
        (8_000, &f, 2_000, &a, 0),
        (10_000, &f, 0, &none, 0),
        (9_500, &none, 0, &none, 500),
    ] {
        says!(w.c().try_set_split(d, &driver_bps, fleet, &fleet_bps, agent, &agent_bps), Error::BadSplit);
    }
    let me = Some(w.driver.clone());
    says!(w.c().try_set_split(d, &8_000, &me, &2_000, &none, &0), Error::SameParty);
    says!(w.c().try_set_split(d, &8_000, &none, &0, &me, &2_000), Error::SameParty);
    says!(w.c().try_set_split(d, &6_000, &f, &2_000, &f, &2_000), Error::SameParty);
    says!(w.c().try_set_split(d, &8_000, &Some(w.id.clone()), &2_000, &none, &0), Error::SameParty);
    says!(w.c().try_set_split(d, &8_000, &Some(w.escrow.clone()), &2_000, &none, &0), Error::SameParty);
    assert_eq!(w.c().split(d).driver_bps, 10_000, "nothing was set");
    // All of it to a partner is allowed: the driver signed it.
    w.c().set_split(d, &0, &f, &10_000, &none, &0);
    let t = w.started(1);
    w.c().release(&t);
    assert_eq!(w.purses(), [9900, 0, 80, 0, 20, 0, 0]);
}

#[test]
fn shares_need_the_driver_and_the_admin() {
    let w = World::new();
    let args: Vec<Val> = (&w.driver, 8_000u32, Some(w.fleet.clone()), 2_000u32, None::<Address>, 0u32).into_val(&w.env);
    let set = || w.c().try_set_split(&w.driver, &8_000, &Some(w.fleet.clone()), &2_000, &None, &0);
    for who in [&[&w.admin][..], &[&w.driver], &[&w.operator, &w.driver], &[&w.admin, &w.fleet], &[]] {
        w.only_signed_by(who, "set_split", args.clone());
        assert!(set().is_err());
    }
    w.only_signed_by(&[&w.admin, &w.driver], "set_split", args);
    assert!(set().is_ok());
    assert_eq!(w.c().split(&w.driver).fleet_bps, 2_000);
}

/* ── cancelling ── */

#[test]
fn rider_cancels_before_arrival_gets_all_of_it() {
    let w = World::new();
    w.link(2_000, 500);
    let t = w.lock(1);
    w.c().cancel_by_rider(&t);
    assert_eq!(w.purses(), [10000, 0, 0, 0, 0, 0, 0]);
    assert_eq!((w.state(&t), w.there(&t)), (State::Cancelled, escrow::State::Cancelled));
}

#[test]
fn the_cancellation_fee_is_the_drivers_alone() {
    let w = World::new();
    w.link(2_000, 500);
    let t = w.lock(1);
    w.e().arrive(&t);
    w.c().cancel_by_rider(&t);
    assert_eq!(w.purses(), [9980, 20, 0, 0, 0, 0, 0], "20% of the fare to the driver, none to the partners or Wheelers");
}

#[test]
fn driver_cancels_before_or_after_arrival_rider_gets_all_of_it() {
    for arrived in [false, true] {
        let w = World::new();
        w.link(2_000, 500);
        let t = w.lock(1);
        if arrived {
            w.e().arrive(&t);
        }
        w.c().cancel_by_driver(&t);
        assert_eq!(w.purses(), [10000, 0, 0, 0, 0, 0, 0]);
    }
}

#[test]
fn once_started_nobody_can_cancel() {
    let w = World::new();
    let t = w.started(1);
    assert!(w.c().try_cancel_by_rider(&t).is_err());
    assert!(w.c().try_cancel_by_driver(&t).is_err());
    assert_eq!(w.state(&t), State::Open, "a refused cancel changes nothing here either");
    assert_eq!(w.purses(), [9900, 0, 0, 0, 0, 100, 0]);
    w.c().release(&t);
    assert_eq!(w.purses(), [9900, 80, 0, 0, 20, 0, 0]);
}

/* ── out of time ── */

#[test]
fn a_frozen_trip_paid_out_is_shared_as_a_release() {
    let w = World::new();
    w.link(2_000, 500);
    let t = w.started(1);
    w.at(3 * HOUR);
    assert!(w.c().try_release(&t).is_err(), "its time is up");
    assert_eq!(w.state(&t), State::Open);
    w.e().expire(&t);
    w.c().resolve(&t, &escrow::Outcome::PayDriver);
    assert_eq!(w.purses(), [9900, 60, 16, 4, 20, 0, 0]);
    assert_eq!((w.state(&t), w.there(&t)), (State::Resolved, escrow::State::Resolved));
}

#[test]
fn a_frozen_trip_refunded_pays_nobody_here() {
    let w = World::new();
    w.link(2_000, 500);
    let t = w.lock(1);
    w.at(3 * HOUR);
    w.e().expire(&t);
    w.c().resolve(&t, &escrow::Outcome::RefundRider);
    assert_eq!(w.purses(), [10000, 0, 0, 0, 0, 0, 0]);
    assert_eq!(w.state(&t), State::Resolved);
    assert!(w.c().try_resolve(&t, &escrow::Outcome::PayDriver).is_err());
}

#[test]
fn a_trip_not_frozen_is_not_resolved() {
    let w = World::new();
    let t = w.started(1);
    assert!(w.c().try_resolve(&t, &escrow::Outcome::PayDriver).is_err());
    assert_eq!(w.state(&t), State::Open);
    assert_eq!(w.purses(), [9900, 0, 0, 0, 0, 100, 0]);
}

/* ── a trip ended on the escrow itself ── */

#[test]
fn a_fee_from_a_cancel_on_the_escrow_itself_reaches_the_driver_and_only_them() {
    let w = World::new();
    w.link(2_000, 500);
    let t = w.lock(1);
    w.e().arrive(&t);
    w.e().cancel_by_rider(&t);
    assert_eq!(w.purses(), [9980, 0, 0, 0, 0, 0, 20], "the fee was paid to this contract and nobody passed it on");
    assert_eq!(w.state(&t), State::Open);
    // The fee is 2 USDC: not a unit more, whoever asks.
    says!(w.c().try_rescue(&t, &(2 * USDC + 1)), Error::BadAmount);
    says!(w.c().try_rescue(&t, &-1), Error::BadAmount);
    for who in [&w.operator, &w.driver, &w.rider, &w.fleet] {
        w.only_signed_by(&[who], "rescue", (&t, 2 * USDC).into_val(&w.env));
        assert!(w.c().try_rescue(&t, &(2 * USDC)).is_err());
    }
    w.only_signed_by(&[&w.admin], "rescue", (&t, 2 * USDC).into_val(&w.env));
    w.c().rescue(&t, &(2 * USDC));
    assert_eq!(w.purses(), [9980, 20, 0, 0, 0, 0, 0], "to the driver whole, as a cancellation fee is");
    assert_eq!(w.state(&t), State::Cancelled);
    w.env.mock_all_auths();
    says!(w.c().try_rescue(&t, &0), Error::WrongState);
}

#[test]
fn a_fare_resolved_on_the_escrow_itself_is_shared_and_no_more_than_it_paid() {
    let w = World::new();
    w.link(2_000, 500);
    let [a, b] = [w.started(1), w.lock(2)];
    w.at(3 * HOUR);
    w.e().expire(&a);
    w.e().expire(&b);
    w.e().resolve(&a, &escrow::Outcome::PayDriver);
    w.e().resolve(&b, &escrow::Outcome::RefundRider);
    assert_eq!(w.purses(), [9900, 0, 0, 0, 20, 0, 80]);
    says!(w.c().try_rescue(&a, &(8 * USDC + 1)), Error::BadAmount);
    w.c().rescue(&a, &(8 * USDC));
    assert_eq!(w.purses(), [9900, 60, 16, 4, 20, 0, 0]);
    // The refunded one sent nothing here: there is nothing to take, and its record closes.
    says!(w.c().try_rescue(&b, &1), Error::BadAmount);
    w.c().rescue(&b, &0);
    assert_eq!((w.state(&a), w.state(&b)), (State::Resolved, State::Resolved));
}

#[test]
fn nothing_is_rescued_from_a_trip_still_running_or_one_ended_here() {
    let w = World::new();
    let [a, b, c] = [w.lock(1), w.started(2), w.started(3)];
    says!(w.c().try_rescue(&a, &0), Error::WrongState);
    says!(w.c().try_rescue(&b, &0), Error::WrongState);
    w.c().release(&c);
    says!(w.c().try_rescue(&c, &0), Error::WrongState);
    w.at(3 * HOUR);
    w.e().expire(&b);
    says!(w.c().try_rescue(&b, &0), Error::WrongState);
    says!(w.c().try_rescue(&w.trip(9), &0), Error::NoSuchTrip);
}

/* ── refusals ── */

#[test]
fn every_ending_is_final() {
    let w = World::new();
    w.link(2_000, 500);
    let [a, b, c] = [w.started(1), w.lock(2), w.lock(3)];
    w.c().release(&a);
    w.c().cancel_by_rider(&b);
    w.c().cancel_by_driver(&c);
    let after = w.purses();
    for t in [&a, &b, &c] {
        says!(w.c().try_release(t), Error::WrongState);
        says!(w.c().try_cancel_by_rider(t), Error::WrongState);
        says!(w.c().try_cancel_by_driver(t), Error::WrongState);
        says!(w.c().try_resolve(t, &escrow::Outcome::PayDriver), Error::WrongState);
        says!(w.c().try_rescue(t, &0), Error::WrongState);
    }
    assert_eq!(w.purses(), after);
}

#[test]
fn a_trip_locks_once_and_a_refused_lock_leaves_nothing() {
    let w = World::new();
    let t = w.lock(1);
    says!(w.c().try_lock(&t, &w.rider, &w.driver, &USDC, &0), Error::AlreadyLocked);
    w.c().cancel_by_rider(&t);
    says!(w.c().try_lock(&t, &w.rider, &w.driver, &USDC, &0), Error::AlreadyLocked);
    let u = w.trip(2);
    // The escrow refuses these; nothing may be left here either.
    for (amount, commission) in [(0, 0), (-1, 0), (10, 11), (1_001 * USDC, 0)] {
        assert!(w.c().try_lock(&u, &w.rider, &w.driver, &amount, &commission).is_err());
    }
    says!(w.c().try_lock(&u, &w.rider, &w.rider, &USDC, &0), Error::SameParty);
    says!(w.c().try_lock(&u, &w.rider, &w.id, &USDC, &0), Error::SameParty);
    says!(w.c().try_lock(&u, &w.rider, &w.escrow, &USDC, &0), Error::SameParty);
    assert_eq!(w.c().trip(&u), None);
    assert_eq!(w.e().trip(&u), None);
    assert_eq!(w.purses(), [10000, 0, 0, 0, 0, 0, 0]);
}

#[test]
fn a_trip_this_contract_never_locked() {
    let w = World::new();
    // Locked on the escrow the old way, the driver paid directly: none of this contract's business.
    let t = w.trip(7);
    w.e().lock(&t, &w.rider, &w.driver, &USDC, &0);
    says!(w.c().try_release(&t), Error::NoSuchTrip);
    says!(w.c().try_cancel_by_rider(&t), Error::NoSuchTrip);
    says!(w.c().try_cancel_by_driver(&t), Error::NoSuchTrip);
    says!(w.c().try_resolve(&t, &escrow::Outcome::PayDriver), Error::NoSuchTrip);
    says!(w.c().try_rescue(&t, &0), Error::NoSuchTrip);
    w.e().start(&t);
    w.e().release(&t);
    assert_eq!(w.has(&w.driver), USDC, "and the old way still pays the driver");
}

#[test]
fn each_step_needs_its_own_signer() {
    let w = World::new();
    let [a, b, c] = [w.lock(1), w.lock(2), w.lock(3)];
    let one = |t: &BytesN<32>| -> Vec<Val> { (t,).into_val(&w.env) };
    // The rider's cancel: nobody else's yes will do.
    for who in [&w.driver, &w.operator, &w.admin] {
        w.signed_through(&[who], "cancel_by_rider", one(&a), one(&a));
        assert!(w.c().try_cancel_by_rider(&a).is_err());
    }
    w.only_signed_by(&[&w.rider], "cancel_by_rider", one(&a));
    assert!(w.c().try_cancel_by_rider(&a).is_err(), "the rider's yes has to reach the escrow");
    w.signed_through(&[&w.rider], "cancel_by_rider", one(&a), one(&a));
    assert!(w.c().try_cancel_by_rider(&a).is_ok());
    // The driver's cancel: this contract makes the call on the escrow, so the driver's yes here is all it takes.
    for who in [&w.rider, &w.operator, &w.admin, &w.fleet] {
        w.only_signed_by(&[who], "cancel_by_driver", one(&b));
        assert!(w.c().try_cancel_by_driver(&b).is_err());
    }
    w.only_signed_by(&[&w.driver], "cancel_by_driver", one(&b));
    assert!(w.c().try_cancel_by_driver(&b).is_ok());
    // A frozen trip: the admin.
    w.env.mock_all_auths();
    w.at(3 * HOUR);
    w.e().expire(&c);
    let here: Vec<Val> = (&c, escrow::Outcome::PayDriver).into_val(&w.env);
    for who in [&w.operator, &w.driver, &w.rider] {
        w.signed_through(&[who], "resolve", here.clone(), here.clone());
        assert!(w.c().try_resolve(&c, &escrow::Outcome::PayDriver).is_err());
    }
    w.signed_through(&[&w.admin], "resolve", here.clone(), here);
    assert!(w.c().try_resolve(&c, &escrow::Outcome::PayDriver).is_ok());
    assert_eq!(w.purses(), [9900, 80, 0, 0, 20, 0, 0]);
}

/* ── the whole of it ── */

#[test]
fn money_in_is_money_out_through_both_contracts() {
    let mut seed: u64 = 7;
    let mut next = |n: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % n
    };
    for round in 0..30u64 {
        let w = World::new();
        let total = 1_000 * USDC;
        // Each trip, and what the escrow paid here for it that has not been passed on.
        let mut trips: std::vec::Vec<(BytesN<32>, i128)> = std::vec::Vec::new();
        let mut clock = 0;
        let outcome = if round % 2 == 0 { escrow::Outcome::PayDriver } else { escrow::Outcome::RefundRider };
        for step in 0..45u8 {
            clock += next(1_000);
            w.at(clock);
            match next(13) {
                0 => {
                    let (fleet_bps, agent_bps) = ([0u32, 1_000, 2_500, 9_999][next(4) as usize], [0u32, 1, 500][next(3) as usize]);
                    if fleet_bps + agent_bps <= 10_000 {
                        w.link(fleet_bps, agent_bps);
                    }
                }
                1 | 2 | 3 => {
                    let t = w.trip(step + 1);
                    let amount = 1 + next(40 * USDC as u64) as i128;
                    let commission = (amount * next(101) as i128) / 100;
                    if w.c().try_lock(&t, &w.rider, &w.driver, &amount, &commission).is_ok() {
                        trips.push((t, 0));
                    }
                }
                x if !trips.is_empty() => {
                    let i = next(trips.len() as u64) as usize;
                    let t = trips[i].0.clone();
                    let before = w.has(&w.id);
                    match x {
                        4 => drop(w.e().try_arrive(&t)),
                        5 => drop(w.e().try_start(&t)),
                        6 => drop(w.c().try_release(&t)),
                        7 => drop(w.c().try_cancel_by_rider(&t)),
                        8 => drop(w.c().try_cancel_by_driver(&t)),
                        9 => drop(w.e().try_expire(&t)),
                        10 => drop(w.c().try_resolve(&t, &outcome)),
                        // Ended on the escrow itself, behind this contract's back.
                        11 => {
                            if next(2) == 0 {
                                drop(w.e().try_cancel_by_rider(&t));
                            } else {
                                drop(w.e().try_resolve(&t, &outcome));
                            }
                            trips[i].1 += w.has(&w.id) - before;
                        }
                        _ => {
                            if w.c().try_rescue(&t, &trips[i].1).is_ok() {
                                trips[i].1 = 0;
                            }
                        }
                    }
                }
                _ => {}
            }
            let held: i128 = trips
                .iter()
                .map(|(t, _)| w.e().trip(t).unwrap())
                .filter(|t| matches!(t.state, escrow::State::Locked | escrow::State::Arrived | escrow::State::Started | escrow::State::Frozen))
                .map(|t| t.amount)
                .sum();
            let stray: i128 = trips.iter().map(|(_, s)| s).sum();
            assert_eq!(w.has(&w.escrow), held, "the escrow holds exactly the open fares");
            assert_eq!(w.has(&w.id), stray, "and this contract only what was sent behind its back");
            let all: i128 = [&w.rider, &w.driver, &w.fleet, &w.agent, &w.treasury, &w.escrow, &w.id].iter().map(|a| w.has(a)).sum();
            assert_eq!(all, total, "nothing is made or lost");
        }
    }
}

#[test]
fn every_change_says_so() {
    let w = World::new();
    let count = |f: &dyn Fn()| {
        f();
        w.env.events().all().filter_by_contract(&w.id).events().len()
    };
    assert_eq!(count(&|| w.link(2_000, 500)), 1);
    let [a, b, c, d] = [w.trip(1), w.trip(2), w.trip(3), w.trip(4)];
    for t in [&a, &b, &c, &d] {
        assert_eq!(count(&|| w.c().lock(t, &w.rider, &w.driver, &USDC, &0)), 1);
    }
    w.e().start(&a);
    assert_eq!(count(&|| w.c().release(&a)), 1);
    assert_eq!(count(&|| w.c().cancel_by_rider(&b)), 1);
    w.e().arrive(&d);
    w.e().cancel_by_rider(&d);
    assert_eq!(count(&|| w.c().rescue(&d, &(USDC / 5))), 2, "how it ended, and that it was rescued");
    w.at(3 * HOUR);
    w.e().expire(&c);
    assert_eq!(count(&|| w.c().resolve(&c, &escrow::Outcome::PayDriver)), 2, "the shares, and that it was resolved");
}

#[test]
fn records_are_kept_past_their_trip() {
    let w = World::new();
    w.link(2_000, 0);
    let t = w.lock(1);
    let (trip, split) = w.env.as_contract(&w.id, || {
        let store = w.env.storage().persistent();
        (store.get_ttl(&crate::Key::Trip(t.clone())), store.get_ttl(&crate::Key::Split(w.driver.clone())))
    });
    assert!(trip >= crate::TRIP_BELOW, "{trip}");
    assert!(split >= crate::SPLIT_BELOW, "{split}");
}

/* ── upgrading ── */

#[test]
fn an_upgrade_keeps_the_address_the_shares_and_a_trip_in_progress() {
    let w = World::new();
    w.link(2_000, 500);
    let t = w.started(1);
    let hash = w.env.deployer().upload_contract_wasm(BUILT);
    for who in [&w.operator, &w.driver, &w.rider] {
        w.only_signed_by(&[who], "upgrade", (&hash,).into_val(&w.env));
        assert!(w.c().try_upgrade(&hash).is_err());
    }
    assert_eq!(w.c().config().version, 1);
    w.only_signed_by(&[&w.admin], "upgrade", (&hash,).into_val(&w.env));
    w.c().upgrade(&hash);
    assert_eq!(w.env.events().all().filter_by_contract(&w.id).events().len(), 1, "it says so");
    w.env.mock_all_auths();
    // The same address, now running the built code, with everything it had.
    let cfg = w.c().config();
    assert_eq!((cfg.version, &cfg.admin, &cfg.escrow, &cfg.token), (2, &w.admin, &w.escrow, &w.token));
    let s = w.c().split(&w.driver);
    assert_eq!((s.driver_bps, s.fleet, s.fleet_bps, s.agent, s.agent_bps), (7_500, Some(w.fleet.clone()), 2_000, Some(w.agent.clone()), 500));
    assert_eq!(w.state(&t), State::Open);
    w.c().release(&t);
    assert_eq!(w.purses(), [9900, 60, 16, 4, 20, 0, 0], "a trip locked before the upgrade ends as it was locked");
    // And a whole new trip under the new code, upgraded once more.
    let u = w.lock(2);
    w.c().upgrade(&hash);
    assert_eq!(w.c().config().version, 3);
    w.e().arrive(&u);
    w.c().cancel_by_rider(&u);
    assert_eq!(w.purses(), [9880, 80, 16, 4, 20, 0, 0]);
}
