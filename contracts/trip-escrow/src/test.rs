extern crate std;

use crate::{Error, Outcome, State, TripEscrow, TripEscrowClient};
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, IntoVal, Val, Vec,
};

const USDC: i128 = 10_000_000;
const HOUR: u64 = 3600;
const START: u64 = 1_796_000_000;

struct World {
    env: Env,
    id: Address,
    token: Address,
    admin: Address,
    operator: Address,
    treasury: Address,
    rider: Address,
    driver: Address,
}

impl World {
    fn new() -> World {
        let env = Env::default();
        env.ledger().set_timestamp(START);
        let token = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
        let [admin, operator, treasury, rider, driver] = [(); 5].map(|_| Address::generate(&env));
        let id = env.register(TripEscrow, (&admin, &operator, &treasury, &token, 2_000u32, 3 * HOUR));
        let w = World { env, id, token, admin, operator, treasury, rider, driver };
        w.env.mock_all_auths();
        StellarAssetClient::new(&w.env, &w.token).mint(&w.rider, &(1_000 * USDC));
        w
    }
    fn c(&self) -> TripEscrowClient<'_> {
        TripEscrowClient::new(&self.env, &self.id)
    }
    fn trip(&self, n: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[n; 32])
    }
    fn lock(&self, n: u8) -> BytesN<32> {
        let t = self.trip(n);
        self.c().lock(&t, &self.rider, &self.driver, &(10 * USDC), &(2 * USDC));
        t
    }
    fn at(&self, seconds: u64) {
        self.env.ledger().set_timestamp(START + seconds);
    }
    fn has(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(who)
    }
    /// rider, driver, treasury, contract
    fn purses(&self) -> [i128; 4] {
        [self.has(&self.rider), self.has(&self.driver), self.has(&self.treasury), self.has(&self.id)].map(|x| x / USDC)
    }
    fn state(&self, t: &BytesN<32>) -> State {
        self.c().trip(t).unwrap().state
    }
    /// Only `who` signs, and only for this call.
    fn only_signed_by(&self, who: &[&Address], f: &str, args: Vec<Val>) {
        let invoke = MockAuthInvoke { contract: &self.id, fn_name: f, args, sub_invokes: &[] };
        let auths: std::vec::Vec<MockAuth> = who.iter().map(|a| MockAuth { address: a, invoke: &invoke }).collect();
        self.env.mock_auths(&auths);
    }
}

// What a generated try_ call gives back, whichever way its error is typed.
macro_rules! says {
    ($call:expr, $error:expr) => {
        match $call {
            Err(Ok(e)) => assert_eq!(e, $error.into()),
            _ => panic!("not refused as {:?}", $error),
        }
    };
}
#[test]
fn a_whole_trip_pays_the_driver_and_wheelers() {
    let w = World::new();
    let t = w.lock(1);
    assert_eq!(w.purses(), [990, 0, 0, 10]);
    w.c().arrive(&t);
    w.c().start(&t);
    assert_eq!(w.purses(), [990, 0, 0, 10], "nothing moves until it ends");
    w.c().release(&t);
    assert_eq!(w.purses(), [990, 8, 2, 0]);
    assert_eq!(w.state(&t), State::Released);
}

#[test]
fn rider_cancels_before_arrival_gets_all_of_it() {
    let w = World::new();
    let t = w.lock(1);
    w.c().cancel_by_rider(&t);
    assert_eq!(w.purses(), [1000, 0, 0, 0]);
}

#[test]
fn rider_cancels_after_arrival_leaves_the_driver_the_fee() {
    let w = World::new();
    let t = w.lock(1);
    w.c().arrive(&t);
    w.c().cancel_by_rider(&t);
    assert_eq!(w.purses(), [998, 2, 0, 0], "20% to the driver, none to Wheelers");
}

#[test]
fn driver_cancels_before_or_after_arrival_rider_gets_all_of_it() {
    for arrived in [false, true] {
        let w = World::new();
        let t = w.lock(1);
        if arrived {
            w.c().arrive(&t);
        }
        w.c().cancel_by_driver(&t);
        assert_eq!(w.purses(), [1000, 0, 0, 0]);
    }
}

#[test]
fn once_started_nobody_can_cancel() {
    let w = World::new();
    let t = w.lock(1);
    w.c().start(&t);
    says!(w.c().try_cancel_by_rider(&t), Error::WrongState);
    says!(w.c().try_cancel_by_driver(&t), Error::WrongState);
    w.c().release(&t);
}

#[test]
fn expiry_is_three_hours_to_the_second_at_every_stage() {
    for stage in 0..3 {
        let w = World::new();
        let t = w.lock(1);
        if stage > 0 {
            w.c().arrive(&t);
        }
        if stage > 1 {
            w.c().start(&t);
        }
        w.at(3 * HOUR - 1);
        says!(w.c().try_expire(&t), Error::NotExpired);
        w.at(3 * HOUR);
        // Its time is up even before anyone says so: nothing else moves it.
        says!(w.c().try_release(&t), Error::Expired);
        says!(w.c().try_cancel_by_rider(&t), Error::Expired);
        says!(w.c().try_cancel_by_driver(&t), Error::Expired);
        says!(w.c().try_arrive(&t), Error::Expired);
        says!(w.c().try_start(&t), Error::Expired);
        w.env.mock_auths(&[]); // anyone may
        w.c().expire(&t);
        assert_eq!(w.state(&t), State::Frozen);
        assert_eq!(w.purses(), [990, 0, 0, 10]);
        w.env.mock_all_auths();
        says!(w.c().try_release(&t), Error::WrongState);
        says!(w.c().try_cancel_by_rider(&t), Error::WrongState);
        says!(w.c().try_expire(&t), Error::WrongState);
    }
}

#[test]
fn a_trip_can_still_end_in_its_last_second() {
    let w = World::new();
    let t = w.lock(1);
    w.c().start(&t);
    w.at(3 * HOUR - 1);
    w.c().release(&t);
    assert_eq!(w.purses(), [990, 8, 2, 0]);
}

#[test]
fn a_frozen_trip_is_refunded_or_paid_once_and_nowhere_else() {
    for (outcome, end) in [(Outcome::RefundRider, [1000, 0, 0, 0]), (Outcome::PayDriver, [990, 8, 2, 0])] {
        let w = World::new();
        let t = w.lock(1);
        says!(w.c().try_resolve(&t, &outcome), Error::WrongState);
        w.at(3 * HOUR);
        w.c().expire(&t);
        w.c().resolve(&t, &outcome);
        assert_eq!(w.purses(), end);
        assert_eq!(w.state(&t), State::Resolved);
        says!(w.c().try_resolve(&t, &outcome), Error::WrongState);
    }
}

#[test]
fn every_ending_is_final() {
    let w = World::new();
    let ended = [1u8, 2, 3].map(|n| w.lock(n));
    w.c().start(&ended[0]);
    w.c().release(&ended[0]);
    w.c().cancel_by_rider(&ended[1]);
    w.c().cancel_by_driver(&ended[2]);
    let before = w.purses();
    for t in &ended {
        says!(w.c().try_arrive(t), Error::WrongState);
        says!(w.c().try_start(t), Error::WrongState);
        says!(w.c().try_release(t), Error::WrongState);
        says!(w.c().try_cancel_by_rider(t), Error::WrongState);
        says!(w.c().try_cancel_by_driver(t), Error::WrongState);
        says!(w.c().try_resolve(t, &Outcome::PayDriver), Error::WrongState);
    }
    w.at(4 * HOUR);
    for t in &ended {
        says!(w.c().try_expire(t), Error::WrongState);
    }
    assert_eq!(w.purses(), before);
}

#[test]
fn a_trip_locks_once_even_after_it_ended() {
    let w = World::new();
    let t = w.lock(1);
    says!(w.c().try_lock(&t, &w.rider, &w.driver, &USDC, &0), Error::AlreadyLocked);
    w.c().cancel_by_rider(&t);
    says!(w.c().try_lock(&t, &w.rider, &w.driver, &USDC, &0), Error::AlreadyLocked);
    // The next driver on the same ride is a lock of its own.
    w.lock(2);
}

#[test]
fn bad_amounts_and_parties_are_refused() {
    let w = World::new();
    let t = w.trip(9);
    for (amount, commission) in [(0, 0), (-1, 0), (10, -1), (10, 11), (i64::MAX as i128 + 1, 0), (i128::MAX, 0)] {
        says!(w.c().try_lock(&t, &w.rider, &w.driver, &amount, &commission), Error::BadAmount);
    }
    says!(w.c().try_lock(&t, &w.rider, &w.rider, &USDC, &0), Error::SameParty);
    says!(w.c().try_lock(&t, &w.rider, &w.id, &USDC, &0), Error::SameParty);
    assert!(w.c().try_lock(&t, &w.rider, &w.driver, &(1_001 * USDC), &0).is_err(), "more than they have");
    assert_eq!(w.purses(), [1000, 0, 0, 0]);
    assert_eq!(w.c().trip(&t), None, "a refused lock leaves nothing");
}

#[test]
fn a_trip_that_was_never_locked() {
    let w = World::new();
    let t = w.trip(7);
    says!(w.c().try_arrive(&t), Error::NoSuchTrip);
    says!(w.c().try_release(&t), Error::NoSuchTrip);
    says!(w.c().try_expire(&t), Error::NoSuchTrip);
    says!(w.c().try_resolve(&t, &Outcome::PayDriver), Error::NoSuchTrip);
}

#[test]
fn the_fee_rounds_down_and_nothing_is_lost() {
    for amount in [1i128, 4, 5, 7, 99_999_999] {
        let w = World::new();
        let t = w.trip(1);
        w.c().lock(&t, &w.rider, &w.driver, &amount, &0);
        w.c().arrive(&t);
        w.c().cancel_by_rider(&t);
        assert_eq!(w.has(&w.driver), amount / 5);
        assert_eq!(w.has(&w.rider), 1_000 * USDC - amount / 5);
        assert_eq!(w.has(&w.id), 0);
    }
}

#[test]
fn all_of_the_fare_can_be_commission_and_none_of_it_can() {
    let w = World::new();
    for (n, commission, end) in [(1u8, 0, [990, 10, 0, 0]), (2, 10 * USDC, [980, 10, 10, 0])] {
        let t = w.trip(n);
        w.c().lock(&t, &w.rider, &w.driver, &(10 * USDC), &commission);
        w.c().start(&t);
        w.c().release(&t);
        assert_eq!(w.purses(), end);
    }
}

/* ── who must sign ── */

#[test]
fn lock_needs_the_rider_and_wheelers() {
    let w = World::new();
    let t = w.trip(1);
    let args: Vec<Val> = (&t, &w.rider, &w.driver, USDC, 0i128).into_val(&w.env);
    // The rider's yes covers the fare leaving their account, so a refusal below is about who did not sign.
    let moved: Vec<Val> = (&w.rider, &w.id, USDC).into_val(&w.env);
    let transfer = [MockAuthInvoke { contract: &w.token, fn_name: "transfer", args: moved, sub_invokes: &[] }];
    let with = MockAuthInvoke { contract: &w.id, fn_name: "lock", args: args.clone(), sub_invokes: &transfer };
    let bare = MockAuthInvoke { contract: &w.id, fn_name: "lock", args, sub_invokes: &[] };
    let rider = MockAuth { address: &w.rider, invoke: &with };
    let wheelers = MockAuth { address: &w.operator, invoke: &bare };
    let driver = MockAuth { address: &w.driver, invoke: &with };
    let admin = MockAuth { address: &w.admin, invoke: &bare };
    for signers in [&[rider.clone()][..], &[wheelers.clone()], &[driver.clone(), wheelers.clone()], &[rider.clone(), admin.clone()], &[rider.clone(), driver.clone()], &[]] {
        w.env.mock_auths(signers);
        assert!(w.c().try_lock(&t, &w.rider, &w.driver, &USDC, &0).is_err());
    }
    // Signed for one fare and driver, not another.
    w.env.mock_auths(&[rider.clone(), wheelers.clone()]);
    assert!(w.c().try_lock(&t, &w.rider, &w.driver, &(2 * USDC), &0).is_err());
    let other = Address::generate(&w.env);
    assert!(w.c().try_lock(&t, &w.rider, &other, &USDC, &0).is_err());
    w.env.mock_auths(&[rider, wheelers]);
    w.c().lock(&t, &w.rider, &w.driver, &USDC, &0);
    assert_eq!(w.has(&w.id), USDC);
}

#[test]
fn each_step_needs_its_own_signer() {
    let w = World::new();
    let t = w.lock(1);
    let args: Vec<Val> = (&t,).into_val(&w.env);
    let everyone = [&w.admin, &w.operator, &w.treasury, &w.rider, &w.driver];

    for (f, who) in [("arrive", &w.operator), ("start", &w.operator), ("cancel_by_rider", &w.rider), ("cancel_by_driver", &w.driver)] {
        for signer in everyone.iter().filter(|a| **a != who) {
            w.only_signed_by(&[signer], f, args.clone());
            let failed = match f {
                "arrive" => w.c().try_arrive(&t).is_err(),
                "start" => w.c().try_start(&t).is_err(),
                "cancel_by_rider" => w.c().try_cancel_by_rider(&t).is_err(),
                _ => w.c().try_cancel_by_driver(&t).is_err(),
            };
            assert!(failed, "{f} with the wrong signer");
        }
    }
    w.only_signed_by(&[&w.operator], "start", args.clone());
    w.c().start(&t);

    // The driver alone cannot take the fare, nor can Wheelers give it.
    for signers in [&[&w.driver][..], &[&w.operator], &[&w.rider, &w.operator], &[&w.admin, &w.operator], &[&w.rider, &w.driver]] {
        w.only_signed_by(signers, "release", args.clone());
        assert!(w.c().try_release(&t).is_err());
    }
    w.only_signed_by(&[&w.driver, &w.operator], "release", args);
    w.c().release(&t);
    assert_eq!(w.purses(), [990, 8, 2, 0]);
}

#[test]
fn only_the_admin_resolves_and_sets() {
    let w = World::new();
    let t = w.lock(1);
    w.at(3 * HOUR);
    w.c().expire(&t);
    for who in [&w.operator, &w.rider, &w.driver, &w.treasury] {
        w.only_signed_by(&[who], "resolve", (&t, Outcome::PayDriver).into_val(&w.env));
        assert!(w.c().try_resolve(&t, &Outcome::PayDriver).is_err());
        w.only_signed_by(&[who], "set_rules", (100u32, HOUR).into_val(&w.env));
        assert!(w.c().try_set_rules(&100, &HOUR).is_err());
        w.only_signed_by(&[who], "set_paused", (true,).into_val(&w.env));
        assert!(w.c().try_set_paused(&true).is_err());
        w.only_signed_by(&[who], "set_operator", (who,).into_val(&w.env));
        assert!(w.c().try_set_operator(who).is_err());
    }
    w.only_signed_by(&[&w.admin], "resolve", (&t, Outcome::RefundRider).into_val(&w.env));
    w.c().resolve(&t, &Outcome::RefundRider);
}

/* ── rules, pause, keys ── */

#[test]
fn new_rules_are_for_new_trips_only() {
    let w = World::new();
    let old = w.lock(1);
    w.c().set_rules(&500, &HOUR);
    let new = w.lock(2);
    w.c().arrive(&old);
    w.c().arrive(&new);
    assert_eq!(w.c().trip(&old).unwrap().expires_at, START + 3 * HOUR);
    assert_eq!(w.c().trip(&new).unwrap().expires_at, START + HOUR);
    w.c().cancel_by_rider(&old);
    assert_eq!(w.has(&w.driver), 2 * USDC);
    w.c().cancel_by_rider(&new);
    assert_eq!(w.has(&w.driver), 2 * USDC + USDC / 2);
}

#[test]
fn rules_have_limits() {
    let w = World::new();
    for (bps, secs) in [(5_001, 3 * HOUR), (u32::MAX, 3 * HOUR), (2_000, 599), (2_000, 24 * HOUR + 1), (2_000, u64::MAX)] {
        says!(w.c().try_set_rules(&bps, &secs), Error::BadRules);
    }
    w.c().set_rules(&0, &600);
    w.c().set_rules(&5_000, &(24 * HOUR));
}

#[test]
fn paused_stops_new_locks_and_no_exit() {
    let w = World::new();
    let [a, b, c, d] = [1u8, 2, 3, 4].map(|n| w.lock(n));
    w.c().set_paused(&true);
    says!(w.c().try_lock(&w.trip(5), &w.rider, &w.driver, &USDC, &0), Error::Paused);
    w.c().start(&a);
    w.c().release(&a);
    w.c().cancel_by_rider(&b);
    w.c().cancel_by_driver(&c);
    w.at(3 * HOUR);
    w.c().expire(&d);
    w.c().resolve(&d, &Outcome::RefundRider);
    assert_eq!(w.has(&w.id), 0);
    w.c().set_paused(&false);
    w.lock(6);
}

#[test]
fn the_backend_key_can_be_changed_and_the_old_one_stops() {
    let w = World::new();
    let t = w.lock(1);
    let new = Address::generate(&w.env);
    w.c().set_operator(&new);
    says!(w.c().try_set_operator(&w.admin), Error::SameParty);
    w.only_signed_by(&[&w.operator], "arrive", (&t,).into_val(&w.env));
    assert!(w.c().try_arrive(&t).is_err());
    w.only_signed_by(&[&new], "arrive", (&t,).into_val(&w.env));
    w.c().arrive(&t);
}

#[test]
#[should_panic]
fn the_admin_and_the_backend_are_never_one_key() {
    let env = Env::default();
    let a = Address::generate(&env);
    env.register(TripEscrow, (&a, &a, &a, &Address::generate(&env), 2_000u32, 3 * HOUR));
}

/* ── the money ── */

#[test]
fn one_trips_end_never_touches_anothers_fare() {
    let w = World::new();
    let [a, b, c] = [1u8, 2, 3].map(|n| w.lock(n));
    assert_eq!(w.has(&w.id), 30 * USDC);
    w.c().start(&a);
    w.c().release(&a);
    assert_eq!(w.has(&w.id), 20 * USDC);
    w.c().cancel_by_rider(&b);
    assert_eq!(w.has(&w.id), 10 * USDC);
    w.at(3 * HOUR);
    w.c().expire(&c);
    assert_eq!(w.has(&w.id), 10 * USDC, "frozen: still here");
}

#[test]
fn money_in_is_money_out_whatever_happens() {
    let mut seed: u64 = 42;
    let mut next = |n: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % n
    };
    for round in 0..40u64 {
        let w = World::new();
        let total = 1_000 * USDC;
        let mut trips: std::vec::Vec<BytesN<32>> = std::vec::Vec::new();
        let mut clock = 0;
        for step in 0..40u8 {
            clock += next(1_200);
            w.at(clock);
            match next(9) {
                0 | 1 => {
                    let t = w.trip(step + 1);
                    let amount = 1 + next(40 * USDC as u64) as i128;
                    let commission = (amount * next(101) as i128) / 100;
                    if w.c().try_lock(&t, &w.rider, &w.driver, &amount, &commission).is_ok() {
                        trips.push(t);
                    }
                }
                x if !trips.is_empty() => {
                    let t = trips[next(trips.len() as u64) as usize].clone();
                    match x {
                        2 => drop(w.c().try_arrive(&t)),
                        3 => drop(w.c().try_start(&t)),
                        4 => drop(w.c().try_release(&t)),
                        5 => drop(w.c().try_cancel_by_rider(&t)),
                        6 => drop(w.c().try_cancel_by_driver(&t)),
                        7 => drop(w.c().try_expire(&t)),
                        _ => drop(w.c().try_resolve(&t, if round % 2 == 0 { &Outcome::PayDriver } else { &Outcome::RefundRider })),
                    }
                }
                _ => {}
            }
            let held: i128 = trips
                .iter()
                .map(|t| w.c().trip(t).unwrap())
                .filter(|t| matches!(t.state, State::Locked | State::Arrived | State::Started | State::Frozen))
                .map(|t| t.amount)
                .sum();
            assert_eq!(w.has(&w.id), held, "the contract holds exactly the open fares");
            assert_eq!(w.has(&w.rider) + w.has(&w.driver) + w.has(&w.treasury) + w.has(&w.id), total, "and nothing is made or lost");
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
    let [a, b] = [w.trip(1), w.trip(2)];
    assert_eq!(count(&|| w.c().lock(&a, &w.rider, &w.driver, &USDC, &0)), 1);
    assert_eq!(count(&|| w.c().arrive(&a)), 1);
    assert_eq!(count(&|| w.c().start(&a)), 1);
    assert_eq!(count(&|| w.c().release(&a)), 1);
    assert_eq!(count(&|| w.c().lock(&b, &w.rider, &w.driver, &USDC, &0)), 1);
    w.at(3 * HOUR);
    assert_eq!(count(&|| w.c().expire(&b)), 1);
    assert_eq!(count(&|| w.c().resolve(&b, &Outcome::PayDriver)), 1);
}

#[test]
fn a_trips_record_is_kept_past_its_trip() {
    let w = World::new();
    let t = w.lock(1);
    let left = w.env.as_contract(&w.id, || w.env.storage().persistent().get_ttl(&crate::Key::Trip(t.clone())));
    assert!(left >= crate::TRIP_BELOW, "{left}");
}
