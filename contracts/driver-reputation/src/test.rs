extern crate std;

use crate::{escrow, split, DriverReputation, DriverReputationClient, Error, Stats};
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, IntoVal, Val, Vec,
};

const USDC: i128 = 10_000_000;
const HOUR: u64 = 3600;
const START: u64 = 1_796_000_000;
/// This contract as built (`stellar contract build`, kept in wasm/): what an upgrade puts in place.
const BUILT: &[u8] = include_bytes!("../../wasm/driver_reputation.wasm");

/// The escrow and the split contract here are the built code (wasm/), not stand-ins.
struct World {
    env: Env,
    token: Address,
    escrow: Address,
    split: Address,
    id: Address,
    admin: Address,
    operator: Address,
    rider: Address,
    driver: Address,
    fleet: Address,
}

impl World {
    fn new() -> World {
        let env = Env::default();
        env.ledger().set_timestamp(START);
        let token = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
        let [admin, operator, treasury, rider, driver, fleet] = [(); 6].map(|_| Address::generate(&env));
        let escrow = env.register(escrow::WASM, (&admin, &operator, &treasury, &token, 2_000u32, 3 * HOUR));
        let split = env.register(split::WASM, (&admin, &escrow));
        let id = env.register(DriverReputation, (&admin, &escrow, &split));
        let w = World { env, token, escrow, split, id, admin, operator, rider, driver, fleet };
        w.env.mock_all_auths();
        StellarAssetClient::new(&w.env, &w.token).mint(&w.rider, &(1_000 * USDC));
        w
    }
    fn c(&self) -> DriverReputationClient<'_> {
        DriverReputationClient::new(&self.env, &self.id)
    }
    fn e(&self) -> escrow::Client<'_> {
        escrow::Client::new(&self.env, &self.escrow)
    }
    fn s(&self) -> split::Client<'_> {
        split::Client::new(&self.env, &self.split)
    }
    fn trip(&self, n: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[n; 32])
    }
    /// Locked through the split contract, as trips are.
    fn lock(&self, n: u8) -> BytesN<32> {
        let t = self.trip(n);
        self.s().lock(&t, &self.rider, &self.driver, &(10 * USDC), &(2 * USDC));
        t
    }
    fn released(&self, n: u8) -> BytesN<32> {
        let t = self.lock(n);
        self.e().start(&t);
        self.s().release(&t);
        t
    }
    fn at(&self, seconds: u64) {
        self.env.ledger().set_timestamp(START + seconds);
    }
    fn stats(&self, who: &Address) -> [u32; 3] {
        let Stats { trips, ratings, stars } = self.c().driver(who);
        [trips, ratings, stars]
    }
    fn only_signed_by(&self, who: &[&Address], f: &str, args: Vec<Val>) {
        let invoke = MockAuthInvoke { contract: &self.id, fn_name: f, args, sub_invokes: &[] };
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

#[test]
fn a_released_trip_counts_for_the_driver_who_drove_it() {
    let w = World::new();
    w.s().set_split(&w.driver, &8_000, &Some(w.fleet.clone()), &2_000, &None, &0);
    let t = w.released(1);
    assert_eq!(w.e().trip(&t).unwrap().driver, w.split, "the escrow only knows the split contract");
    w.c().record(&t);
    assert_eq!(w.stats(&w.driver), [1, 0, 0]);
    assert_eq!(w.stats(&w.split), [0, 0, 0], "not the contract that stood in for them");
    assert_eq!(w.stats(&w.fleet), [0, 0, 0], "nor their fleet owner");
    let m = w.c().trip(&t).unwrap();
    assert_eq!((m.driver, m.rider, m.stars), (w.driver.clone(), w.rider.clone(), 0));
}

#[test]
fn a_trip_paid_straight_from_the_escrow_counts_too() {
    let w = World::new();
    let t = w.trip(1);
    w.e().lock(&t, &w.rider, &w.driver, &USDC, &0);
    w.e().start(&t);
    w.e().release(&t);
    w.c().record(&t);
    assert_eq!(w.stats(&w.driver), [1, 0, 0]);
}

#[test]
fn anyone_may_record_and_a_trip_counts_once() {
    let w = World::new();
    let t = w.released(1);
    w.env.mock_auths(&[]);
    w.c().record(&t);
    w.c().record(&t);
    w.c().record(&t);
    assert_eq!(w.stats(&w.driver), [1, 0, 0]);
    assert_eq!(w.env.events().all().filter_by_contract(&w.id).events().len(), 0, "a trip already counted says nothing");
}

#[test]
fn only_a_released_fare_counts() {
    let w = World::new();
    says!(w.c().try_record(&w.trip(9)), Error::NoSuchTrip);
    let [locked, arrived, started, by_rider, by_driver, paid, refunded] = [1, 2, 3, 4, 5, 6, 7].map(|n| w.lock(n));
    w.e().arrive(&arrived);
    w.e().start(&started);
    w.e().arrive(&by_rider);
    w.s().cancel_by_rider(&by_rider);
    w.s().cancel_by_driver(&by_driver);
    for t in [&locked, &arrived, &started, &by_rider, &by_driver] {
        says!(w.c().try_record(t), Error::NotReleased);
        says!(w.c().try_rate(t, &5), Error::NotReleased);
    }
    // Out of time and decided by the admin, even in the driver's favour: the fare was not released.
    w.at(3 * HOUR);
    for t in [&paid, &refunded, &started] {
        w.e().expire(t);
        says!(w.c().try_record(t), Error::NotReleased);
    }
    w.s().resolve(&paid, &split::Outcome::PayDriver);
    w.s().resolve(&refunded, &split::Outcome::RefundRider);
    for t in [&paid, &refunded] {
        says!(w.c().try_record(t), Error::NotReleased);
        says!(w.c().try_rate(t, &5), Error::NotReleased);
    }
    assert_eq!(w.stats(&w.driver), [0, 0, 0]);
}

#[test]
fn the_rider_rates_once_from_one_to_five() {
    let w = World::new();
    let t = w.released(1);
    for stars in [0, 6, 100, u32::MAX] {
        says!(w.c().try_rate(&t, &stars), Error::BadStars);
    }
    assert_eq!(w.stats(&w.driver), [0, 0, 0], "a refused rating counts nothing");
    // Rating a trip nobody had recorded counts it as well.
    w.c().rate(&t, &4);
    assert_eq!(w.stats(&w.driver), [1, 1, 4]);
    for stars in [1, 4, 5] {
        says!(w.c().try_rate(&t, &stars), Error::AlreadyRated);
    }
    w.c().record(&t);
    assert_eq!(w.stats(&w.driver), [1, 1, 4]);
    assert_eq!(w.c().trip(&t).unwrap().stars, 4);
}

#[test]
fn only_that_trips_rider_rates_it() {
    let w = World::new();
    let t = w.released(1);
    let other = Address::generate(&w.env);
    let args: Vec<Val> = (&t, 1u32).into_val(&w.env);
    for who in [&w.driver, &w.admin, &w.operator, &w.fleet, &other] {
        w.only_signed_by(&[who], "rate", args.clone());
        assert!(w.c().try_rate(&t, &1).is_err());
    }
    // Signed for one star, not five.
    w.only_signed_by(&[&w.rider], "rate", args.clone());
    assert!(w.c().try_rate(&t, &5).is_err());
    assert_eq!(w.stats(&w.driver)[1], 0);
    w.only_signed_by(&[&w.rider], "rate", args);
    w.c().rate(&t, &1);
    assert_eq!(w.stats(&w.driver), [1, 1, 1]);
}

#[test]
fn ratings_add_up_per_driver() {
    let w = World::new();
    let [a, b, c] = [w.released(1), w.released(2), w.released(3)];
    // Another driver, another rider.
    let [driver2, rider2] = [(); 2].map(|_| Address::generate(&w.env));
    StellarAssetClient::new(&w.env, &w.token).mint(&rider2, &(10 * USDC));
    let d = w.trip(4);
    w.s().lock(&d, &rider2, &driver2, &USDC, &0);
    w.e().start(&d);
    w.s().release(&d);
    w.c().rate(&a, &5);
    w.c().rate(&b, &4);
    w.c().record(&c);
    w.c().rate(&d, &2);
    assert_eq!(w.stats(&w.driver), [3, 2, 9], "three trips, two rated: 4.5");
    assert_eq!(w.stats(&driver2), [1, 1, 2]);
    assert_eq!(w.stats(&Address::generate(&w.env)), [0, 0, 0]);
    assert_eq!(TokenClient::new(&w.env, &w.token).balance(&w.id), 0, "it never holds money");
}

#[test]
fn every_change_says_so() {
    let w = World::new();
    let [a, b] = [w.released(1), w.released(2)];
    let count = |f: &dyn Fn()| {
        f();
        w.env.events().all().filter_by_contract(&w.id).events().len()
    };
    assert_eq!(count(&|| w.c().record(&a)), 1);
    assert_eq!(count(&|| w.c().rate(&a, &5)), 1);
    assert_eq!(count(&|| w.c().rate(&b, &3)), 2, "counted, and rated");
}

#[test]
fn records_are_kept() {
    let w = World::new();
    let t = w.released(1);
    w.c().rate(&t, &5);
    let (trip, driver) = w.env.as_contract(&w.id, || {
        let store = w.env.storage().persistent();
        (store.get_ttl(&crate::Key::Trip(t.clone())), store.get_ttl(&crate::Key::Driver(w.driver.clone())))
    });
    assert!(trip >= crate::KEEP_BELOW, "{trip}");
    assert!(driver >= crate::KEEP_BELOW, "{driver}");
}

#[test]
fn an_upgrade_keeps_the_address_and_every_record() {
    let w = World::new();
    let [a, b] = [w.released(1), w.released(2)];
    w.c().rate(&a, &5);
    let hash = w.env.deployer().upload_contract_wasm(BUILT);
    for who in [&w.operator, &w.driver, &w.rider] {
        w.only_signed_by(&[who], "upgrade", (&hash,).into_val(&w.env));
        assert!(w.c().try_upgrade(&hash).is_err());
    }
    w.only_signed_by(&[&w.admin], "upgrade", (&hash,).into_val(&w.env));
    w.c().upgrade(&hash);
    assert_eq!(w.env.events().all().filter_by_contract(&w.id).events().len(), 1, "it says so");
    w.env.mock_all_auths();
    let cfg = w.c().config();
    assert_eq!((cfg.version, &cfg.admin, &cfg.escrow, &cfg.split), (2, &w.admin, &w.escrow, &w.split));
    assert_eq!(w.stats(&w.driver), [1, 1, 5]);
    // Under the new code: a trip rated before stays rated once, and the next one counts.
    says!(w.c().try_rate(&a, &1), Error::AlreadyRated);
    w.c().rate(&b, &3);
    assert_eq!(w.stats(&w.driver), [2, 2, 8]);
}
