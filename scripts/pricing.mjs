#!/usr/bin/env node
// Pricing from the server, in a word or two. No restart: every service
// reloads the settings within a minute.
//
//   npm run pricing                          what is switched on, and the last prices shown
//   npm run pricing model-on                 let the model set prices (a little under today's, within its limits)
//   npm run pricing model-off                back to floor + rules (the model still records its number)
//   npm run pricing quotes                   the last 15 prices shown, with what set each
//   npm run pricing discount 700             the most the model may take off a trip, in naira
//   npm run pricing closest 150              the least a model price may sit above the other app
//   npm run pricing premium 300              how far above the other app the floor sits
//   npm run pricing period evening 4000      a premium of its own for a part of the day (morning 05–12,
//   npm run pricing period night 1500-3000   ...or a range: traffic, a busy area, an outer area and the
//                                            weekend place each trip in it (the same trip, the same
//                                            amount for half an hour)
//   npm run pricing report [DAYS]            prices shown, matched to the rides they became (default 7 days)
//                                            afternoon 12–16, evening 16–21, night 21–05, Lagos time)
//   npm run pricing period evening off       that part back to the general premium
//   npm run pricing indrive quiet 500 268 50 the other app's figures: base, per km, per minute
//   npm run pricing indrive rush 575 308 58
//   npm run pricing try 15.5 23              price a trip (km, minutes) now, with the model off and on
//
// The price by the clock, learned each night from what trips really cost:
//   npm run pricing curve                    each hour's multiplier, weekday and weekend, and what it learned from
//   npm run pricing curve fit                what the last four weeks of prices say now (saves nothing)
//   npm run pricing curve fit save           use it now instead of waiting for the night
//   npm run pricing curve on                 price by the curve (in place of rush/quiet); relearned at 03:00 each night
//   npm run pricing curve off                back to the rush and quiet figures
//
// The live surge, from our own riders, drivers and bids: up when busy, down when quiet:
//   npm run pricing surge                    the surge in each zone and the city now, and why
//   npm run pricing surge on|off
//   npm run pricing surge max 1.4            the most it may lift the other app's fare (at most 2)
//   npm run pricing surge min 0.9            the most it may take off when quiet (0.9 = 10%; 1 = never down; at least 0.8)
//   npm run pricing simulate 19.9 25         a made-up day of our market, two minutes at a time, priced with the
//                                            settings saved now: what riders would see and the least they could offer
//
//   npm run pricing ceiling 1000             never more than ₦1,000 over the higher of Linc and inDrive for the trip (off: no ceiling)
//   npm run pricing extra 800                ₦800 on top of every price, after everything else (0: none);
//                                            part of the fare, so the driver keeps it
//   npm run pricing lift 1                   how far traffic and a busy area may lift a price past the floor
//                                            (1: never past it, so never more than the other app + the premium; at most 3)
//   npm run pricing trials 0.1               the share of trips shown a trial price (0 to switch off)
//
//   npm run pricing floor on                 never under the other app + the premium (off: our own rate only)
//   npm run pricing traffic on               slow roads cost more (Google's live time against an empty road)
//   npm run pricing demand on                a busy area costs more (requests against drivers there)
//
// Outer areas, where drivers are few and come back empty:
//   npm run pricing areas                    each area's factors, and how its trips went in the last 30 days
//   npm run pricing area ikorodu 1.4 1.25    pickup factor, then drop-off factor (1 = no change, at most 2)
//   npm run pricing area-fit [save]          what the prices collected in each area say its factor should be
//   npm run pricing try 25 55 ikorodu        price a trip picked up in that area
//
// The other app's figures, from prices read off it by hand:
//   npm run pricing sample 15.5 23 5800       a trip of 15.5 km and 23 minutes cost ₦5,800 just now
//   npm run pricing sample 16 33 7200 rush    ...taken in rush hours (or "quiet"), when adding it later
//   npm run pricing sample 9.6 28 7200 at=2026-10-24T18:00   ...seen then (Lagos time): a weekend price typed in later teaches the weekend
//   npm run pricing linc                     Linc as the guide: on or off, its figures, where we sit, its prices
//   npm run pricing linc on|off              price at Linc's price for the trip (never under inDrive's high end)
//   npm run pricing linc above 300           sit ₦300 above Linc (0 the same; -200 under)
//   npm run pricing linc night 1.15          how much more Linc charges at night (22:00–05:00)
//   npm run pricing linc sample 14 27 7400 [at=2026-10-26T13:10]   a price read off Linc (km, minutes, price)
//   npm run pricing linc zones on|off|outer  Linc's zone lifts: every zone, none, or only the zones named (outer, island…)
//   npm run pricing linc recent 14 | off     each zone's lift from Linc's last 14 days of prices, where the zone has one
//   npm run pricing linc percent 8 12        aim 8% over Linc's price; the ceiling never under 12% over it
//   npm run pricing linc below 3 | off       never more than 97% of Linc's price for the trip (3% under it)
//   npm run pricing indrive guide on [-200..200] | off   suggest inDrive's one-click price (its figures), ± that
//   npm run pricing indrive band 4 8 [save]  never more than 4% under inDrive, last of all; only lifts, no trip under
//                                            today (shows the prices before and after; "save" uses it). indrive band off: back to before
//   npm run pricing indrive band 4 8 75 [save]   read inDrive higher: the price it was at or under on 75 trips in 100
//                                            (50, 60, 70, 75 or 80; 70 at first). Higher: more trips lifted, by more
//   npm run pricing indrive band 4 8 cut [save]   the same, and over 8% above inDrive is brought down too
//   npm run pricing indrive band figures 4200 425 4   inDrive's figures for the band: base, per km, per minute
//   npm run pricing indrive band table 4.1:4650 9:8000 [save]   inDrive's price by km for the band, off the sheet (table off: the level's)
//   npm run pricing outer cap 17000 | off    a trip touching an outer area (not Epe) is never suggested above it
//   npm run pricing raise 10 | 0             every price up 10%, after every other rule (the minimum and the outer cap
//                                            included); the lowest offer and the top bid move with it. 0: off
//   npm run pricing short 30 8 14 [save]     short trips up 30%: the full 30% under 8 km, fading to nothing by 14 km
//                                            (shows the prices before and after; "save" uses it). short 0 save: off
//   npm run pricing taper 30 40 [save]      past 30 km, each further km costs only 40% of what it would (no cap):
//   npm run pricing taper 18 20 40 [save]   ...only up to 40 km: each km after it at its full price again (a fixed amount off)
//                                            replays the last 14 days of real trips with it, cap on and cap off. taper off save: off
//   npm run pricing cut 25 9 6 [save]        medium and long trips 25% under what they show now: the full 25% from
//                                            9 km, fading in from 6 km, short trips untouched; last of all. cut 0 save: off
//   npm run pricing cut far 5 25 20 [save]   from 25 km the cut is 5% instead, changing over from 20 km (very long trips
//                                            at inDrive's price). cut far off save: the one cut for every length again
//   npm run pricing outer areas ikorodu,alimosho,ajah,ibeju-lekki,badagry   which areas the cap is for
//   npm run pricing minimum share 0.85 | off the lowest offer is that share of the suggested price (off: the fixed gap)
//   npm run pricing linc bonus 10 1000|off   price against Linc before its bonus (10%, at most ₦1,000); prices are saved as shown
//   npm run pricing linc sample 6.4 26 7290 short [at=…]   with its zone: short, central, island or outer
//   npm run pricing linc fit km [save]       Linc's figures from base + per km only (no minutes)
//   npm run pricing linc samples builtin     the Linc prices in the code, with their zones, in place of the saved ones
//   npm run pricing linc zones on|off        Linc's price by zone (off until enough prices carry their zone)
//   npm run pricing linc fit [save]          Linc's figures from its prices (saves with "save")
//   npm run pricing sample 25 55 16000 ikorodu   ...a trip picked up in an outer area (any order after the price)
//   npm run pricing sample 9.5 28 5200 ikeja      ...a trip from or to an area inside Lagos (maryland, ikeja,
//                                                 surulere, lekki, ajah): Yaba and the Island are the standard
//   npm run pricing samples                   every price collected
//   npm run pricing fit                       what figures they give, and how far off today's are (saves nothing)
//   npm run pricing fit save                  use them
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { prisma, pricingClient } = require('@wheleers/db');
const config = require('../packages/config/dist/index.js');
const { fitMarket } = await import('./fit-market.mjs');

const [command = 'status', ...rest] = process.argv.slice(2);
const naira = (v) => (v == null ? '—' : `₦${Math.round(Number(v)).toLocaleString('en-NG')}`);
const number = (text, label) => {
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be a number, e.g. 300`);
  return n;
};

async function quotes(take) {
  const rows = await prisma.pricingQuote.findMany({ orderBy: { createdAt: 'desc' }, take });
  if (rows.length === 0) { console.log('No prices have been shown yet.'); return; }
  console.table(rows.map((q) => ({
    when: q.createdAt.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', hour12: false, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
    km: Number(q.distanceKm.toFixed(1)),
    min: Math.round(q.durationSeconds / 60),
    otherApp: naira(q.marketFareNgn),
    rules: naira(q.rulesFareNgn),
    model: naira(q.modelFareNgn),
    shown: naira(q.suggestedFareNgn),
    setBy: q.setBy,
  })));
}

async function status() {
  const { settings, updatedAt, updatedBy } = await pricingClient.loadSettings();
  const ml = config.getPricingMlModel();
  const on = (v) => (v ? 'ON' : 'off');
  const f = (x) => `base ${naira(x.baseNgn)}, ${naira(x.perKmNgn)} a km, ${naira(x.perMinuteNgn)} a minute`;
  console.log(`Floor (other app + ${naira(settings.premiumNgn)}): ${on(settings.marketFloorOn)}`);
  console.log(`  by time of day: ${config.DAY_PERIODS.map((p) => `${p} ${premiumText(settings, p)}`).join(', ')}  (now: ${config.dayPeriodOf()})`);
  console.log(`Linc as the guide: ${on(settings.lincOn)}  ${naira(settings.linc.baseNgn)} + ${naira(settings.linc.perKmNgn)} a km + ${naira(settings.linc.perMinuteNgn)} a minute, ${settings.lincAboveNgn === 0 ? 'at its price' : `${naira(Math.abs(settings.lincAboveNgn))} ${settings.lincAboveNgn > 0 ? 'above' : 'under'} it`}, from ${settings.lincSamples.length} Linc prices${settings.lincOn ? '; the extra and margin below are not added' : ''}  (npm run pricing linc)`);
  console.log(`  Linc by zone: ${zonesSaid(settings)}  (npm run pricing linc zones on|off|outer)`);
  console.log(`Ceiling: ${settings.ceilingAboveNgn === null ? 'off' : `never more than ${naira(settings.ceilingAboveNgn)} over the higher of Linc and inDrive for the trip; beats every lift`}  (npm run pricing ceiling N|off)`);
  console.log(`Flat extra on top of every price: ${settings.extraNgn > 0 ? naira(settings.extraNgn) : 'none'}`);
  console.log(`Margin that grows with the fare: ${settings.marginPercent > 0 ? `${settings.marginPercent}% of the other app's fare` : 'none'}  (npm run pricing margin N)`);
  console.log(`Never under inDrive's high end: ×${settings.marketHigh} our guess${settings.marketHighFittedAt ? `, learned ${lagosTime(new Date(settings.marketHighFittedAt))}` : ' (until 5 of its prices teach it)'}`);
  console.log(`inDrive as the guide: ${on(settings.indriveGuideOn)}${settings.indriveOffsetNgn ? `, ${settings.indriveOffsetNgn > 0 ? '+' : '−'}${naira(Math.abs(settings.indriveOffsetNgn))}` : ''}  (npm run pricing indrive guide on [N] | off)`);
  console.log(`inDrive's band: ${bandSaid(settings)}  (npm run pricing indrive band 4 8 [70] [save] | indrive band off)`);
  console.log(`Under Linc: ${settings.lincBelowPercent === null ? 'off' : `never more than ${100 - settings.lincBelowPercent}% of Linc's price`}  (npm run pricing linc below 3 | off)`);
  console.log(`Every price raised: ${settings.raisePercent > 0 ? `${settings.raisePercent}%, after every rule (₦10,000 shows as ${naira(Math.ceil(Math.round(10000 * (1 + settings.raisePercent / 100) * 100) / 100 / 50) * 50)})` : 'off'}  (npm run pricing raise 10 | 0)`);
  console.log(`Short trips raised: ${settings.shortRaisePercent > 0 ? `${settings.shortRaisePercent}% under ${settings.shortRaiseKm} km, fading to nothing by ${settings.shortRaiseEndKm} km` : 'off'}  (npm run pricing short 30 8 14 [save] | short 0 save)`);
  console.log(`Long-trip taper: ${settings.taperKm === null ? 'off' : `past ${settings.taperKm} km each further km costs ${settings.taperPercent}% of what it would${settings.taperEndKm !== null ? `, up to ${settings.taperEndKm} km (full price for each km after)` : ''}`}  (npm run pricing taper 18 20 40 [save] | taper off save)`);
  console.log(`Medium and long trips cut: ${settings.longCutPercent > 0 ? `${settings.longCutPercent}% from ${settings.longCutKm} km${settings.longCutStartKm < settings.longCutKm ? `, fading in from ${settings.longCutStartKm} km` : ''}${settings.longCutFarPercent === null ? '' : `; from ${settings.longCutFarKm} km ${settings.longCutFarPercent}%`}` : 'off'}  (npm run pricing cut 10 9 6 [save] | cut far 5 25 20 [save] | cut 0 save)`);
  console.log(`Long trips dropped: ${settings.longDropPercent > 0 ? `${settings.longDropPercent}% from ${settings.longDropKm} km${settings.longDropStartKm < settings.longDropKm ? `, fading in from ${settings.longDropStartKm} km` : ''}` : 'off'}  (npm run pricing drop 20 30 20 [save] | drop 0 save)`);
  console.log(`Driver top bid: ${settings.driverBidCapPercent === null ? 'the old ceiling (150% of the recommended rate)' : `${settings.driverBidCapPercent}% over the price the rider was shown`}  (npm run pricing bid cap 25 [save] | bid cap off save)`);
  console.log(`Long trips raised: ${settings.longRaisePercent > 0 ? `${settings.longRaisePercent}% from ${settings.longRaiseKm} km${settings.longRaiseStartKm < settings.longRaiseKm ? `, fading in from ${settings.longRaiseStartKm} km` : ''}` : 'off'}  (npm run pricing long 25 10 [START_KM] [save] | long 0 save)`);
  console.log(`Outer-area cap: ${settings.outerCapNgn === null ? 'off' : `${naira(settings.outerCapNgn)} for ${settings.outerCapAreas.join(', ')} (not ${settings.outerCapExceptAreas.join(', ') || 'none'})`}  (npm run pricing outer cap 17000 | off)`);
  console.log(`Minimum offer: ${settings.minOfferShare !== null ? `${Math.round(settings.minOfferShare * 100)}% of the suggested price (npm run pricing minimum share N | off)` : settings.minOfferGapNgn > 0 ? `the suggested price less ${naira(settings.minOfferGapNgn)}` : 'a tenth off (older rule)'}`);
  console.log(`  other app, quiet hours: ${f(settings.quiet)}`);
  console.log(`  other app, rush hours:  ${f(settings.rush)}`);
  console.log(`Price by the clock (curve): ${on(settings.hourCurveOn)}${settings.hourCurve ? `  now ×${config.curveValueAt(settings.hourCurve, new Date())}` : ''}${settings.hourCurveFittedAt ? `, learned ${lagosTime(new Date(settings.hourCurveFittedAt))}` : ''}`);
  console.log(`Live surge: ${on(settings.surgeOn)}, from ×${settings.surgeMin} when quiet to ×${settings.surgeMax} when busy${settings.surgeOn ? `  (npm run pricing surge for now)` : ''}; never a discount at weekends, holidays, nights or in the rain`);
  const clock = config.lagosClock(new Date());
  const next = config.upcomingHolidays(clock.date, 60, settings.holidays, settings.notHolidays).slice(0, 3);
  console.log(`Today: ${clock.holiday ? `${clock.holiday} (priced as a Sunday)` : clock.dayKind === 'weekday' ? 'weekday' : clock.dayKind === 'saturday' ? 'Saturday' : 'Sunday'}${clock.night ? ', night' : ''}.  Next holidays: ${next.length ? next.map((h) => `${h.date} ${h.name}`).join(', ') : 'none in 60 days'}  (npm run pricing holiday)`);
  console.log(`Rain: ${on(settings.rainOn)}, ×${settings.rainLift} in rain, more in heavy rain${settings.rainLiftFittedAt ? ` (learned ${lagosTime(new Date(settings.rainLiftFittedAt))})` : ' (starting value; learned from prices seen in the rain)'}  (npm run pricing rain)`);
  console.log(`Traffic: ${on(settings.trafficOn)}   Busy area: ${on(settings.demandOn)}`);
  const lifted = config.PRICING_AREAS.filter((a) => settings.areas[a.key].pickup !== 1 || settings.areas[a.key].dropoff !== 1);
  console.log(`Areas (pickup / drop-off): ${lifted.map((a) => `${a.name} ×${settings.areas[a.key].pickup}/×${settings.areas[a.key].dropoff}`).join(', ') || 'none lifted'}; the other ${config.PRICING_AREAS.length - lifted.length} ×1  (npm run pricing areas)`);
  console.log(`Model: ${on(settings.modelOn)}`);
  console.log(ml
    ? `  trained on ${ml.rows.toLocaleString('en-NG')} ${ml.source} quotes, ${ml.trainedAt.slice(0, 10)}`
    : '  this build has no trained model (packages/config/models/pricing-ml.json)');
  if (ml?.realRows) console.log(`  corrected on ${ml.realRows.toLocaleString('en-NG')} real Wheelers quotes`);
  console.log(`  may take off at most ${naira(settings.maxDiscountNgn)} (and a tenth of the fare), and stays ${naira(settings.modelPremiumNgn)} above the other app`);
  console.log(`  ${settings.trialShare > 0 ? `${Math.round(settings.trialShare * 100)} trips in 100 are shown a trial price (never above today's), so it has something to learn from` : 'no trial prices'}`);
  console.log(`Last saved: ${updatedAt ? updatedAt.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', hour12: false }) : 'never'}${updatedBy ? ` by ${updatedBy}` : ''}\n`);
  await quotes(5);
}

const lagosTime = (d) => d.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', hour12: false, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const hh = (h) => `${String(h).padStart(2, '0')}:00`;

/**
 * npm run pricing curve [fit [save] | on | off]: the price by the clock. Each
 * hour's multiplier on the other app's quiet-hour figures: weekdays, Saturdays,
 * and Sundays with public holidays.
 */
async function curve() {
  const [word, also] = rest;
  const { settings } = await pricingClient.loadSettings();
  config.setPricingSettings(settings);
  if (word === 'on' || word === 'off') {
    // Switched on with nothing learned yet, it starts from what rush and quiet charge now: nothing moves at the switch.
    return save((s) => ({ hourCurveOn: word === 'on', ...(word === 'on' && !s.hourCurve ? { hourCurve: config.seedHourCurve(s) } : {}) }), (s) => (s.hourCurveOn
      ? 'Prices now follow the hour curve, learned again each night at 03:00.'
      : 'Prices are back on the rush and quiet figures. The curve is kept for when it is switched on again.'));
  }
  if (word === 'fit') {
    const fit = await pricingClient.learnHourCurve(settings);
    console.log(`Learned from the last 4 weeks: ${fit.used.sample} inDrive prices, ${fit.used.agreed} agreed fares, ${fit.used.bid} driver bids on rides nobody agreed.`);
    const lift = (value, prices, what) => (value === null
      ? `${what}: not yet (${prices} of ${config.MIN_PRICES_FOR_A_LIFT} prices)`
      : `${what}: ×${value} from ${prices} prices`);
    console.log([
      lift(fit.weekendLift, fit.liftPrices.weekend, 'Saturdays, every quiet hour'),
      lift(fit.sundayLift, fit.liftPrices.sunday, 'Sundays and holidays, every hour'),
      lift(fit.nightLift, fit.liftPrices.night, 'Nights 22:00–05:00'),
      lift(fit.rainLift, fit.liftPrices.rain, `Rain (now ×${settings.rainLift})`),
      fit.marketHigh === null
        ? `inDrive's high end: not yet (${fit.marketHighPrices} of ${config.MARKET_HIGH_MIN_PRICES} prices); read at ×${settings.marketHigh}`
        : `inDrive's high end: ×${fit.marketHigh} over our guess, from ${fit.marketHighPrices} prices (now ×${settings.marketHigh}, moves 15% a night)`,
    ].join('\n'));
    console.log('Each hour moves at most 15% in one go; run it again (or let the night do it) to go further.\n');
    console.table(Array.from({ length: 24 }, (_, h) => ({
      hour: hh(h),
      weekday: `×${fit.previous.weekday[h]} → ×${fit.curve.weekday[h]}`,
      'prices (wd)': fit.counts.weekday[h],
      saturday: `×${fit.previous.weekend[h]} → ×${fit.curve.weekend[h]}`,
      'prices (sat)': fit.counts.weekend[h],
      sunday: `×${config.curveDay(fit.previous, 'sunday')[h]} → ×${fit.curve.sunday[h]}`,
      'prices (sun)': fit.counts.sunday[h],
    })));
    if (also !== 'save') { console.log('Nothing saved. "npm run pricing curve fit save" to use it.'); return; }
    const path = await import('node:path');
    const { curveUpdate } = require(path.join(process.cwd(), 'apps/api-gateway/dist/pricing/hour-curve-job.js'));
    await save((s) => curveUpdate(s, fit, new Date()), (s) => (s.hourCurveOn ? `Saved (rain ×${s.rainLift}).` : 'Saved. It prices once "npm run pricing curve on".'));
    return;
  }
  const c = settings.hourCurve ?? config.seedHourCurve(settings);
  console.log(`Price by the clock: ${settings.hourCurveOn ? 'ON' : 'off'}${settings.hourCurve ? '' : ' (nothing learned yet: this is what rush and quiet charge now)'}${settings.hourCurveFittedAt ? `, learned ${lagosTime(new Date(settings.hourCurveFittedAt))}` : ''}`);
  console.log('Each number multiplies the other app\'s quiet-hour figures (base, per km, per minute); the premium goes on top.');
  const quiet = config.quietMarketFareNgn(15, 40, settings);
  console.table(Array.from({ length: 24 }, (_, h) => ({
    hour: hh(h), weekday: `×${c.weekday[h]}`, '15 km, 40 min': naira(quiet * c.weekday[h]),
    saturday: `×${c.weekend[h]}`, ' 15 km, 40 min': naira(quiet * c.weekend[h]),
    sunday: `×${config.curveDay(c, 'sunday')[h]}`, '  15 km, 40 min': naira(quiet * config.curveDay(c, 'sunday')[h]),
  })));
}

/** npm run pricing surge [on | off | max N]: the live surge, and what it reads. */
/**
 * npm run pricing simulate [KM] [MINUTES]: our own market through a made-up
 * weekday, a reading every two minutes as the gateway takes them: a quiet
 * night, riders arriving in the morning, a steady afternoon, the evening
 * rush, a quiet late night. Each step is priced with the settings saved now,
 * so it shows what the live surge does to what a rider sees. Saves nothing.
 */
async function simulate() {
  const km = rest[0] ? number(rest[0], 'km') : 19.9;
  const minutes = rest[1] ? number(rest[1], 'minutes') : 25;
  const { settings } = await pricingClient.loadSettings();
  config.setPricingSettings(settings);
  const path = await import('node:path');
  const { readSurge, stepSurge } = require(path.join(process.cwd(), 'apps/api-gateway/dist/pricing/surge.js'));

  // [Lagos hour, minutes into it, what is going on, the signals the gateway would read]
  const phases = [
    [1, 'Late night: 5 drivers online, nobody booking', { rides: 0, drivers: 5, counter: null, noBidShare: null }, 6],
    [7, 'Morning: riders arrive, drivers ask 15% more', { rides: 6, drivers: 3, counter: 1.15, noBidShare: 0.2 }, 6],
    [13, 'Afternoon: steady, bids at the offer', { rides: 3, drivers: 6, counter: 1, noBidShare: 0 }, 4],
    [18, 'Evening rush: 10 riders for 4 drivers, many unanswered', { rides: 10, drivers: 4, counter: 1.1, noBidShare: 0.6 }, 6],
    [22, 'Late evening: quiet again, 6 drivers, 1 ride', { rides: 1, drivers: 6, counter: null, noBidShare: null }, 6],
  ];
  const weekday = new Date();
  while ([0, 6].includes(weekday.getUTCDay())) weekday.setUTCDate(weekday.getUTCDate() + 1);
  let factor = 1;
  const rows = [];
  for (const [hour, what, signals, steps] of phases) {
    const read = readSurge(signals, settings.surgeMax, settings.surgeMin);
    for (let i = 0; i < steps; i++) {
      factor = settings.surgeOn ? stepSurge(factor, read.target, settings.surgeMin) : 1;
      const at = new Date(Date.UTC(weekday.getUTCFullYear(), weekday.getUTCMonth(), weekday.getUTCDate(), hour - 1, i * 2));
      const fare = config.calculateSuggestedFare(km, { durationSeconds: minutes * 60, trafficRatio: 1, at, surgeFactor: factor });
      rows.push({
        time: `${String(hour).padStart(2, '0')}:${String(i * 2).padStart(2, '0')}`,
        happening: i === 0 ? what : '',
        surge: `×${factor}`,
        heading: i === 0 ? `×${read.target}` : '',
        riderSees: naira(fare.suggestedFareNgn),
        leastOffer: naira(fare.minOfferNgn),
      });
    }
  }
  console.log(`A made-up weekday for a ${km} km, ${minutes}-minute trip, priced with the settings saved now (surge ${settings.surgeOn ? 'ON' : 'off'}, from ×${settings.surgeMin} to ×${settings.surgeMax}):`);
  console.table(rows);
  if (!settings.surgeOn) console.log('The live surge is off, so nothing moves: "npm run pricing surge on".');
  console.log('In real life the readings come from our own riders, drivers and bids every two minutes ("npm run pricing surge").');
}

async function surge() {
  const [word, value] = rest;
  if (word === 'on' || word === 'off') {
    return save(() => ({ surgeOn: word === 'on' }), (s) => (s.surgeOn
      ? `The live surge is ON: our own riders, drivers and bids may lift the other app's fare up to ×${s.surgeMax}. It reads the market every 2 minutes.`
      : 'The live surge is off.'));
  }
  if (word === 'max') {
    return save(() => ({ surgeMax: number(value, 'the most') }), (s) => `The live surge may now lift the other app's fare up to ×${s.surgeMax}.`);
  }
  if (word === 'min') {
    return save(() => ({ surgeMin: number(value, 'the least') }), (s) => (s.surgeMin >= 1
      ? 'The live surge now only ever lifts: a quiet market takes nothing off.'
      : `A quiet market may now take up to ${Math.round((1 - s.surgeMin) * 100)}% off the other app's fare (×${s.surgeMin}).`));
  }
  const { settings } = await pricingClient.loadSettings();
  console.log(`Live surge: ${settings.surgeOn ? 'ON' : 'off'}, from ×${settings.surgeMin} when quiet to ×${settings.surgeMax} when busy`);
  const path = await import('node:path');
  const { RedisClient } = require(path.join(process.cwd(), 'apps/api-gateway/dist/redis/client.js'));
  const redis = new RedisClient(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
  try {
    await redis.connect();
    const raw = await redis.get('pricing:surge');
    if (!raw) { console.log('No reading yet: the gateway reads the market every 2 minutes once it is running.'); return; }
    const areas = JSON.parse(raw);
    console.log(`Read ${lagosTime(new Date(areas[0].at))}, over the last 30 minutes:`);
    console.table(areas.map((a) => ({
      area: a.area,
      surge: `×${a.factor}`,
      heading: a.target === a.factor ? '—' : `×${a.target}`,
      rides: a.rides,
      drivers: a.drivers,
      driversAsk: a.counter === null ? '—' : `${a.counter >= 1 ? '+' : ''}${Math.round((a.counter - 1) * 100)}%`,
      noBid: a.noBidShare === null ? '—' : `${Math.round(a.noBidShare * 100)}%`,
      why: a.why ?? '—',
      reads: a.fromCity ? 'the city (few rides here)' : 'its own rides',
    })));
    if (!settings.surgeOn) console.log('Off: these are what it would do. "npm run pricing surge on" to use them.');
  } finally {
    await redis.disconnect().catch(() => undefined);
  }
}

async function save(change, said) {
  const { settings } = await pricingClient.loadSettings();
  const next = await pricingClient.saveSettings({ ...settings, ...change(settings) }, 'server');
  console.log(`${said(next)} New prices follow within a minute.`);
}

async function model(turnOn) {
  if (turnOn && !config.getPricingMlModel()) {
    console.log('This build has no trained model. Pull the latest code and build, then try again.');
    return;
  }
  const { settings } = await pricingClient.loadSettings();
  if (turnOn && !settings.marketFloorOn) console.log('Note: the floor is off, and the model only prices with the floor on.');
  await save(() => ({ modelOn: turnOn }), (s) => `Model is now ${s.modelOn ? 'ON' : 'off'}.`);
}

const bandSaid = (s) => `${s.indriveBandBelowPercent === null ? 'off' : `never more than ${s.indriveBandBelowPercent}% under inDrive${s.indriveBandCuts ? ` nor ${s.indriveBandAbovePercent}% over it` : ' (only lifts: no trip under today)'}, last of all`}; inDrive's price ${config.indriveBandTableOf(s).length >= 2 ? `${s.indriveBandTable.length >= 2 ? 'its own table' : `level ${s.indriveBandLevel} (inDrive at or under it on ${s.indriveBandLevel} trips in 100)`} by km: ${config.indriveBandTableOf(s).map((p) => `${p.km} km ${naira(p.priceNgn)}`).join(', ')}` : `base ${naira(s.indriveBand.baseNgn)}, ${naira(s.indriveBand.perKmNgn)} a km, ${naira(s.indriveBand.perMinuteNgn)} a minute`}`;

/**
 * npm run pricing indrive band 4 8 [LEVEL] [cut] [save] | band figures BASE KM MINUTE [save] | band off
 * (Timi, 23 Dec 2026: never 8% over inDrive nor 5% under it, on every trip, and always a way back to normal.)
 */
async function indriveBand() {
  const words = rest.slice(1).filter((w) => w !== 'save');
  const saving = rest.includes('save');
  const { settings } = await pricingClient.loadSettings();
  if (words.length === 0) { console.log(`inDrive's band: ${bandSaid(settings)}.`); return; }
  if (words[0] === 'off') {
    return save(() => ({ indriveBandBelowPercent: null, indriveBandAbovePercent: null }), () => "inDrive's band is off: prices are worked out exactly as before it.");
  }
  if (words[0] === 'table') return indriveBandTable(settings, words.slice(1), saving);
  let change;
  if (words[0] === 'figures') {
    const figures = { baseNgn: number(words[1], 'base'), perKmNgn: number(words[2], 'per km'), perMinuteNgn: number(words[3], 'per minute') };
    change = { indriveBand: figures, indriveBandFigures: true };
  } else {
    const below = number(words[0], 'how far under inDrive, in %');
    const above = number(words[1], 'how far over inDrive, in %');
    if (!(below <= 50 && above <= 100)) throw new Error('Say how far under (0 to 50%) and over (0 to 100%) inDrive: npm run pricing indrive band 4 8');
    // "cut": over inDrive + ABOVE is brought down too; without it the band only lifts (no trip under today).
    // A level (50, 60, 70, 75, 80): how high inDrive is read; unsaid, the one saved (70 at first).
    const level = words.slice(2).map(Number).find((n) => config.INDRIVE_BAND_LEVELS.includes(n));
    const odd = words.slice(2).find((w) => w !== 'cut' && !config.INDRIVE_BAND_LEVELS.includes(Number(w)));
    if (odd) throw new Error(`Say a level from ${config.INDRIVE_BAND_LEVELS.join(', ')} and/or cut: npm run pricing indrive band 4 8 70`);
    change = { indriveBandBelowPercent: below, indriveBandAbovePercent: above, indriveBandCuts: words.includes('cut'), ...(level ? { indriveBandLevel: level } : {}) };
  }
  const before = config.normalizePricingSettings({ ...settings, indriveBandBelowPercent: null, indriveBandAbovePercent: null });
  const after = config.normalizePricingSettings({ ...settings, ...change });
  if (after.indriveBandBelowPercent === null) {
    if (!saving) { console.log(`Nothing saved. To use these figures: npm run pricing indrive band figures ${words.slice(1, 4).join(' ')} save`); return; }
    return save(() => change, (s) => `inDrive's band figures are now base ${naira(s.indriveBand.baseNgn)}, ${naira(s.indriveBand.perKmNgn)} a km, ${naira(s.indriveBand.perMinuteNgn)} a minute (the band is off).`);
  }
  // Lagos, clear road: about 2.5 minutes a km plus 4 to get going; a weekday at 10:00 and 15:00 (the hours inDrive was read).
  const minutesFor = (km) => Math.round(km * 2.5 + 4);
  const day = new Date();
  while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
  const lagos = (h) => new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h - 1));
  const quote = (s, km, h) => {
    config.setPricingSettings(s);
    return config.calculateSuggestedFare(km, { durationSeconds: minutesFor(km) * 60, trafficRatio: 1, at: lagos(h) });
  };
  const pct = (a, b) => `${a >= b ? '+' : ''}${Math.round((a / b - 1) * 100)}%`;
  for (const h of [10, 15, 18]) {
    console.log(`A weekday at ${String(h).padStart(2, '0')}:00, clear road: never more than ${after.indriveBandBelowPercent}% under inDrive${after.indriveBandCuts ? `, nor ${after.indriveBandAbovePercent}% over it` : ', never under today'}`);
    console.table([2, 3, 4.1, 6, 9, 13.7, 16.4, 20.6, 25, 34.5, 45].map((km) => {
      const was = quote(before, km, h); const now = quote(after, km, h);
      return { km, minutes: minutesFor(km), inDrive: naira(now.indriveBandNgn), was: naira(was.suggestedFareNgn), wasVsInDrive: pct(was.suggestedFareNgn, now.indriveBandNgn), now: naira(now.suggestedFareNgn), nowVsInDrive: pct(now.suggestedFareNgn, now.indriveBandNgn), lowestOfferNow: naira(now.minOfferNgn), topBidNow: naira(now.maxOfferNgn) };
    }));
  }
  config.setPricingSettings(settings);
  if (!saving) { console.log(`Nothing saved. To use it: npm run pricing indrive band ${words.join(' ')} save   (back to normal: npm run pricing indrive band off)`); return; }
  return save(() => change, (s) => `inDrive's band is on: ${bandSaid(s)}. Back to normal any time: npm run pricing indrive band off.`);
}

/**
 * npm run pricing indrive band table 4.1:4650 9:8000 13.7:9800 16.4:10900 20.6:13300 34.5:18100 [save]
 * npm run pricing indrive band table off [save]          back to the level's table
 * inDrive's price by km for the band, read off the sheet (Timi, 29 Dec 2026: "adjust the prices in red and keep those
 * other 2 competitive"). Shows today's price and the new one at the sheet's trip lengths, 15:00 on a weekday.
 */
async function indriveBandTable(settings, words, saving) {
  let table;
  if (words[0] === 'off') table = [];
  else {
    table = words.map((w) => {
      const m = /^(\d+(?:\.\d+)?):(\d+)$/.exec(w);
      if (!m) throw new Error(`Say each point as KM:PRICE, e.g. 9:8000 (not "${w}"): npm run pricing indrive band table 4.1:4650 9:8000 34.5:18100`);
      return { km: Number(m[1]), priceNgn: Number(m[2]) };
    });
    const kept = config.indriveBandTableFrom(table);
    if (kept.length < 2) throw new Error('Give at least two points: npm run pricing indrive band table 4.1:4650 34.5:18100');
    const dropped = table.filter((p) => !kept.some((k) => k.km === p.km && k.priceNgn === p.priceNgn));
    if (dropped.length) throw new Error(`Each point must cost at least the one before it (a longer trip never cheaper): check ${dropped.map((p) => `${p.km}:${p.priceNgn}`).join(' ')}`);
    table = kept;
  }
  const after = config.normalizePricingSettings({ ...settings, indriveBandTable: table });
  if (after.indriveBandBelowPercent === null) console.log("Note: the band is off, so this table changes no price until it is on (npm run pricing indrive band 4 0 50 cut save).");
  // The sheet's trips (28 Dec 2026, 15:00): km and minutes.
  const trips = [[2, 6], [3, 8], [4.1, 10], [6, 13], [9, 17], [13.7, 24], [16.4, 22], [20.6, 32], [25, 42], [34.5, 62], [45, 85]];
  const day = new Date();
  while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
  const at = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 14));
  const quote = (s, km, min) => { config.setPricingSettings(s); return config.calculateSuggestedFare(km, { durationSeconds: min * 60, trafficRatio: 1, at }); };
  const pct = (a, b) => `${a >= b ? '+' : ''}${Math.round((a / b - 1) * 100)}%`;
  console.log(`inDrive's price for the band, by km: ${config.indriveBandTableOf(after).map((p) => `${p.km} km ${naira(p.priceNgn)}`).join(', ')}${table.length ? '' : ` (level ${after.indriveBandLevel})`}`);
  console.log('A weekday at 15:00, clear road:');
  console.table(trips.map(([km, min]) => {
    const was = quote(settings, km, min); const now = quote(after, km, min);
    return { km, minutes: min, today: naira(was.suggestedFareNgn), now: naira(now.suggestedFareNgn), change: pct(now.suggestedFareNgn, was.suggestedFareNgn), lowestOfferNow: naira(now.minOfferNgn), topBidNow: naira(now.maxOfferNgn) };
  }));
  config.setPricingSettings(settings);
  const again = `npm run pricing indrive band table ${table.length ? table.map((p) => `${p.km}:${p.priceNgn}`).join(' ') : 'off'}`;
  if (!saving) { console.log(`Nothing saved. To use it: ${again} save   (back to the level's table: npm run pricing indrive band table off save)`); return; }
  return save(() => ({ indriveBandTable: table }), (s) => `inDrive's band now reads ${s.indriveBandTable.length >= 2 ? 'its own table' : `level ${s.indriveBandLevel}`}: ${config.indriveBandTableOf(s).map((p) => `${p.km} km ${naira(p.priceNgn)}`).join(', ')}. Back: npm run pricing indrive band table off save`);
}

async function indrive() {
  const [which, base, perKm, perMinute] = rest;
  if (which === 'band') return indriveBand();
  if (which === 'guide') {
    // npm run pricing indrive guide on [OFFSET]   suggest inDrive's one-click price for the trip, ± OFFSET (₦)
    // npm run pricing indrive guide off
    const turnOn = rest[1] === 'on';
    if (!turnOn && rest[1] !== 'off') throw new Error('Say on or off: npm run pricing indrive guide on 0 (or: indrive guide off)');
    const offset = rest[2] === undefined ? undefined : Number(rest[2]);
    if (offset !== undefined && !(Number.isFinite(offset) && Math.abs(offset) <= 1000)) throw new Error('Say the amount over (or under, with a minus) inDrive, at most ₦1,000: npm run pricing indrive guide on -200');
    return save(() => ({ indriveGuideOn: turnOn, ...(offset !== undefined ? { indriveOffsetNgn: offset } : {}) }), (s) => (s.indriveGuideOn
      ? `Prices now follow inDrive's one-click price for the trip${s.indriveOffsetNgn ? ` ${s.indriveOffsetNgn > 0 ? '+' : '−'} ${naira(Math.abs(s.indriveOffsetNgn))}` : ''} (its figures: npm run pricing indrive quiet|rush). Linc as the guide, the extra and the high-end floor are not used while this is on.`
      : 'inDrive is no longer the guide: prices are worked out as before.'));
  }
  if (which !== 'quiet' && which !== 'rush') throw new Error('Say which hours: npm run pricing indrive quiet 500 268 50');
  const figures = { baseNgn: number(base, 'base'), perKmNgn: number(perKm, 'per km'), perMinuteNgn: number(perMinute, 'per minute') };
  await save(() => ({ [which]: figures }), () => `The other app, ${which} hours: base ${naira(figures.baseNgn)}, ${naira(figures.perKmNgn)} a km, ${naira(figures.perMinuteNgn)} a minute.`);
}

async function tryTrip() {
  const km = number(rest[0], 'km');
  const minutes = number(rest[1], 'minutes');
  const area = rest[2] ? areaNamed(rest[2]) : null;
  const { settings } = await pricingClient.loadSettings();
  const origin = area ? { lat: area.center[0], lng: area.center[1] } : undefined;
  const at = (modelOn) => {
    config.setPricingSettings({ ...settings, modelOn });
    return config.calculateSuggestedFare(km, { durationSeconds: minutes * 60, trafficRatio: 1, origin });
  };
  const off = at(false); const on = at(true);
  console.log(`${km} km in ${minutes} minutes${area ? `, picked up in ${area.name} (×${off.areaFactor})` : ''}, priced now (clear road assumed):`);
  console.table([
    { model: 'off', otherApp: naira(off.marketFareNgn), shown: naira(off.suggestedFareNgn), lowestOffer: naira(off.minOfferNgn), highestBid: naira(off.maxOfferNgn), ratePerKm: naira(off.ratePerKmNgn), setBy: off.setBy },
    { model: 'on', otherApp: naira(on.marketFareNgn), shown: naira(on.suggestedFareNgn), lowestOffer: naira(on.minOfferNgn), highestBid: naira(on.maxOfferNgn), ratePerKm: naira(on.ratePerKmNgn), setBy: on.setBy },
  ]);
  console.log(`The model would ${on.suggestedFareNgn < off.suggestedFareNgn ? `take ${naira(off.suggestedFareNgn - on.suggestedFareNgn)} off` : on.suggestedFareNgn > off.suggestedFareNgn ? `add ${naira(on.suggestedFareNgn - off.suggestedFareNgn)}` : 'leave it as it is'}. (It is ${settings.modelOn ? 'ON' : 'off'} right now.)`);
  // The same trip through a weekday, with the model as it is now: what each part of the day charges.
  config.setPricingSettings(settings);
  const weekday = new Date();
  while ([0, 6].includes(weekday.getUTCDay())) weekday.setUTCDate(weekday.getUTCDate() + 1);
  const lagosHour = (h) => new Date(Date.UTC(weekday.getUTCFullYear(), weekday.getUTCMonth(), weekday.getUTCDate(), h - 1));
  console.log('Through a weekday (clear road):');
  console.table([['morning', 8], ['afternoon', 14], ['evening', 18], ['night', 23]].map(([period, h]) => {
    const fare = config.calculateSuggestedFare(km, { durationSeconds: minutes * 60, trafficRatio: 1, origin, at: lagosHour(h) });
    // A range: a clear road on a quiet day, and heavy traffic in a busy area.
    const heavy = config.calculateSuggestedFare(km, { durationSeconds: minutes * 60, trafficRatio: 1.8, demandFactor: 1.5, origin, at: lagosHour(h) });
    const shown = heavy.suggestedFareNgn > fare.suggestedFareNgn ? `${naira(fare.suggestedFareNgn)} quiet, ${naira(heavy.suggestedFareNgn)} in heavy traffic` : naira(fare.suggestedFareNgn);
    return { period, at: `${String(h).padStart(2, '0')}:00`, otherApp: naira(fare.marketFareNgn), premium: premiumText(settings, period), shown };
  }));
}

async function sample() {
  const [km, minutes, price, ...words] = rest;
  const hours = words.find((w) => w === 'rush' || w === 'quiet');
  const atWord = words.find((w) => w.startsWith('at='));
  const areaWord = words.find((w) => w !== 'rush' && w !== 'quiet' && !w.startsWith('at='));
  const area = areaWord ? areaNamed(areaWord) : null;
  // When the price was seen, if not just now: at=2026-10-24T18:00 (Lagos time). A Saturday price
  // typed in on Monday must teach Saturday's hour, not Monday's.
  const now = atWord ? seenAt(atWord.slice(3)) : new Date();
  const row = await prisma.marketSample.create({ data: {
    km: number(km, 'km'), minutes: number(minutes, 'minutes'), priceNgn: number(price, 'the price'),
    rush: hours ? hours === 'rush' : config.isRushHour(now), takenAt: now, addedBy: 'server', area: area?.key ?? null,
  } });
  const { settings } = await pricingClient.loadSettings();
  config.setPricingSettings(settings);
  const factor = area ? settings.areas[area.key].pickup : 1;
  // As prices are made now: by the clock with the curve on, else the rush or quiet figures it was tagged with.
  const f = row.rush ? settings.rush : settings.quiet;
  const ours = (config.hourFactorAt(row.takenAt) !== null
    ? config.marketFareNgn(row.km, row.minutes * 60, row.takenAt)
    : f.baseNgn + f.perKmNgn * row.km + f.perMinuteNgn * row.minutes) * factor;
  console.log(`Saved: ${row.km} km in ${row.minutes} minutes cost ${naira(row.priceNgn)} (${row.rush ? 'rush' : 'quiet'} hours${area ? `, from ${area.name}` : ''}).`);
  console.log(`Our figures would have said ${naira(ours)}: ${naira(Math.abs(ours - Number(row.priceNgn)))} ${ours > Number(row.priceNgn) ? 'too high' : 'too low'}. Run "npm run pricing ${area ? 'area-fit' : 'fit'}" to see what the prices collected so far give.`);
}

/** "2026-10-24T18:00" (or with a space), Lagos time: not in the future, and within the 4 weeks the curve learns from. */
function seenAt(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(text.trim());
  if (!m) throw new Error('at= takes the Lagos date and time the price was seen, like at=2026-10-24T18:00');
  const at = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+01:00`);
  if (Number.isNaN(at.getTime())) throw new Error(`${text} is not a date and time`);
  if (at.getTime() > Date.now() + 5 * 60_000) throw new Error(`${text} is in the future`);
  if (Date.now() - at.getTime() > 28 * 86_400_000) throw new Error(`${text} is more than 4 weeks ago: the curve would not learn from it`);
  return at;
}

async function samples() {
  const rows = await prisma.marketSample.findMany({ orderBy: { takenAt: 'desc' }, take: 60 });
  if (rows.length === 0) { console.log('No prices collected yet. Add one: npm run pricing sample 15.5 23 5800'); return; }
  console.table(rows.map((r) => ({
    taken: r.takenAt.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', hour12: false, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
    hours: r.rush ? 'rush' : 'quiet', area: r.area ?? '', km: r.km, min: r.minutes, price: naira(r.priceNgn), perKm: naira(Number(r.priceNgn) / r.km),
  })));
}

async function fit() {
  // Prices go stale: only the last 60 days count.
  // City-wide figures only: a price from an outer area carries that area's factor, and is fitted by area-fit.
  const { settings } = await pricingClient.loadSettings();
  // With the curve on, every price shapes the figures, an area's divided by its factor; otherwise city-wide prices only.
  const shaped = settings.hourCurveOn && settings.hourCurve;
  const rows = await prisma.marketSample.findMany({ where: { takenAt: { gte: new Date(Date.now() - 60 * 86400_000) }, ...(shaped ? {} : { area: null }) } });
  if (shaped) return fitShape(rows, settings);
  const change = {};
  for (const hours of ['quiet', 'rush']) {
    const mine = rows.filter((r) => r.rush === (hours === 'rush')).map((r) => ({ km: r.km, minutes: r.minutes, priceNgn: Number(r.priceNgn) }));
    const result = fitMarket(mine, settings[hours]);
    const f = result.figures;
    console.log(`${hours} hours: ${mine.length} price${mine.length === 1 ? '' : 's'} in the last 60 days`);
    if (result.fitted === 'nothing') { console.log(`  nothing to fit from: figures stay base ${naira(f.baseNgn)}, ${naira(f.perKmNgn)} a km, ${naira(f.perMinuteNgn)} a minute\n`); continue; }
    console.log(`  fitted ${result.fitted}: base ${naira(f.baseNgn)}, ${naira(f.perKmNgn)} a km, ${naira(f.perMinuteNgn)} a minute`);
    console.log(`  typically off by ${naira(result.missBefore)} now, ${naira(result.missAfter)} with these\n`);
    change[hours] = f;
  }
  if (rest[0] !== 'save') { console.log('Nothing saved. "npm run pricing fit save" to use these figures.'); return; }
  if (Object.keys(change).length === 0) { console.log('Nothing to save.'); return; }
  await pricingClient.saveSettings({ ...settings, ...change }, 'server');
  console.log('Saved. New prices follow within a minute.');
}

/**
 * With the price by the clock on, the figures are one shape for every hour:
 * fitted from all the prices at once, each first divided by its hour's
 * multiplier, so a short trip and a long one, a morning and an evening,
 * all speak to the same base, per km and per minute. The curve is then
 * learned again against the new shape, so the two agree; saved together.
 */
async function fitShape(rows, settings) {
  const hourOf = (at) => config.curveValueAt(settings.hourCurve, at);
  const areaOf = (r) => (r.area ? settings.areas[r.area]?.pickup ?? 1 : 1);
  const mine = rows.map((r) => ({ km: r.km, minutes: r.minutes, priceNgn: Number(r.priceNgn) / hourOf(r.takenAt) / areaOf(r) }));
  const result = fitMarket(mine, settings.quiet);
  const f = result.figures;
  console.log(`Price by the clock is on: one shape for every hour, from all ${mine.length} price${mine.length === 1 ? '' : 's'} in the last 60 days, each with its hour's multiplier taken out.`);
  if (result.fitted === 'nothing') { console.log('Nothing to fit from yet. Add prices: npm run pricing sample KM MINUTES PRICE'); return; }
  console.log(`  fitted ${result.fitted}: base ${naira(f.baseNgn)}, ${naira(f.perKmNgn)} a km, ${naira(f.perMinuteNgn)} a minute (was base ${naira(settings.quiet.baseNgn)}, ${naira(settings.quiet.perKmNgn)}, ${naira(settings.quiet.perMinuteNgn)})`);
  if (mine.length < 6) console.log(`  ${6 - mine.length} more price${6 - mine.length === 1 ? '' : 's'} (short and long trips) and all three figures are fitted.`);

  // The curve again, against the new shape.
  const next = { ...settings, quiet: f };
  config.setPricingSettings(next);
  const curve = await pricingClient.learnHourCurve(next);
  const guess = (r, quiet, c) =>
    (quiet.baseNgn + quiet.perKmNgn * r.km + quiet.perMinuteNgn * r.minutes) * config.curveValueAt(c, r.takenAt) * areaOf(r);
  console.log('\nEach price you collected, and what we would guess for it:');
  console.table(rows.map((r) => ({
    taken: lagosTime(r.takenAt), km: r.km, min: r.minutes, inDrive: naira(r.priceNgn),
    'guess now': naira(guess(r, settings.quiet, settings.hourCurve)), 'guess with these': naira(guess(r, f, curve.curve)),
  })));
  const moved = [];
  for (const [day, name] of [['weekday', 'weekday'], ['saturday', 'Saturday'], ['sunday', 'Sunday']]) {
    const was = config.curveDay(settings.hourCurve, day);
    const now = config.curveDay(curve.curve, day);
    for (let h = 0; h < 24; h++) if (now[h] !== was[h]) moved.push(`${name} ${hh(h)} ×${was[h]} → ×${now[h]}`);
  }
  console.log(moved.length ? `The curve against the new shape: ${moved.join(', ')}` : 'The curve stays as it is against the new shape.');
  if (rest[0] !== 'save') { console.log('\nNothing saved. "npm run pricing fit save" to use the shape and the curve.'); return; }
  await pricingClient.saveSettings({ ...settings, quiet: f, hourCurve: curve.curve, hourCurveFittedAt: new Date().toISOString() }, 'server');
  console.log('\nSaved the shape and the curve. New prices follow within a minute.');
}

function areaNamed(word) {
  const area = config.PRICING_AREAS.find((a) => a.key === word.toLowerCase() || a.name.toLowerCase() === word.toLowerCase());
  if (!area) throw new Error(`No area called "${word}". The areas are: ${config.PRICING_AREAS.map((a) => a.key).join(', ')}`);
  return area;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Each area's factors, and how its trips went: did drivers bid, and how far above our price did they ask? */
async function areas() {
  const { settings } = await pricingClient.loadSettings();
  const since = new Date(Date.now() - 30 * 86400_000);
  const rides = await prisma.ride.findMany({
    where: { createdAt: { gte: since } },
    select: { pickupLat: true, pickupLng: true, destLat: true, destLng: true, fareEstimateNgn: true, riderOfferNgn: true, bids: { select: { amountNgn: true } } },
  });
  const rows = [...config.PRICING_AREAS.map((a) => ({ key: a.key, name: a.name })), { key: null, name: 'Rest of Lagos' }].map(({ key, name }) => {
    const mine = rides.filter((r) => (config.pricingAreaOf(r.pickupLat, r.pickupLng)?.key ?? null) === key);
    const withBids = mine.filter((r) => r.bids.length > 0);
    // How far drivers asked above what was offered: the median of each trip's lowest bid against the rider's offer.
    const asked = withBids.map((r) => {
      const offer = Number(r.riderOfferNgn ?? r.fareEstimateNgn ?? 0);
      return offer > 0 ? Math.min(...r.bids.map((b) => Number(b.amountNgn))) / offer : null;
    }).filter((x) => x !== null);
    const f = key ? settings.areas[key] : null;
    return {
      area: name,
      pickup: f ? `×${f.pickup}` : '—',
      dropoff: f ? `×${f.dropoff}` : '—',
      trips: mine.length,
      noBids: mine.length ? `${Math.round(((mine.length - withBids.length) / mine.length) * 100)}%` : '—',
      driversAsk: asked.length ? `${Math.round((median(asked) - 1) * 100)}% above` : '—',
    };
  });
  console.log('Last 30 days, by where the trip was picked up:');
  console.table(rows);
  console.log('Many trips with no bids, or drivers asking well above the offer, mean the price there is too low: raise it with "npm run pricing area KEY PICKUP DROPOFF".');
}

async function setArea() {
  const area = areaNamed(rest[0] ?? '');
  const { settings } = await pricingClient.loadSettings();
  const pickup = number(rest[1], 'the pickup factor');
  const dropoff = rest[2] !== undefined ? number(rest[2], 'the drop-off factor') : settings.areas[area.key].dropoff;
  await save(() => ({ areas: { ...settings.areas, [area.key]: { pickup, dropoff } } }), (s) => `${area.name}: pickup ×${s.areas[area.key].pickup}, drop-off ×${s.areas[area.key].dropoff}.`);
}

/** What the other app's prices from each area say its pickup factor should be: their price against our city-wide figures. */
/** Inside Lagos: dearer both ways, so a fit sets the drop-off factor too. The outer areas keep theirs. */
const INNER_AREAS = new Set(['maryland', 'ikeja', 'surulere', 'lekki', 'ajah']);

async function areaFit() {
  const { settings } = await pricingClient.loadSettings();
  // Against the guess as prices are made now: by the clock with the curve on.
  config.setPricingSettings(settings);
  const rows = await prisma.marketSample.findMany({ where: { takenAt: { gte: new Date(Date.now() - 60 * 86400_000) }, area: { not: null } } });
  const change = { ...settings.areas };
  let any = false;
  for (const area of config.PRICING_AREAS) {
    const mine = rows.filter((r) => r.area === area.key);
    if (mine.length === 0) { console.log(`${area.name}: no prices collected (now ×${settings.areas[area.key].pickup})`); continue; }
    const ratios = mine.map((r) => {
      if (config.hourFactorAt(r.takenAt) !== null) return Number(r.priceNgn) / config.marketFareNgn(r.km, r.minutes * 60, r.takenAt);
      const f = r.rush ? settings.rush : settings.quiet;
      return Number(r.priceNgn) / (f.baseNgn + f.perKmNgn * r.km + f.perMinuteNgn * r.minutes);
    });
    const said = Math.round(Math.min(config.AREA_FACTOR_MAX, Math.max(1, median(ratios))) * 100) / 100;
    const inner = INNER_AREAS.has(area.key);
    console.log(`${area.name}: ${mine.length} price${mine.length === 1 ? '' : 's'} say ×${said} (now ×${settings.areas[area.key].pickup}${inner ? `, ×${settings.areas[area.key].dropoff} into it` : ''})${mine.length < 5 ? ' — few prices, take it as a hint' : ''}`);
    change[area.key] = inner ? { pickup: said, dropoff: said } : { ...change[area.key], pickup: said };
    any = true;
  }
  if (rest[0] !== 'save') { console.log('\nNothing saved. "npm run pricing area-fit save" to use these factors (inside Lagos both ways; outer areas the pickup).'); return; }
  if (!any) { console.log('Nothing to save.'); return; }
  await pricingClient.saveSettings({ ...settings, areas: change }, 'server');
  console.log('Saved. New prices follow within a minute.');
}

/** npm run pricing period evening 4000 | period evening off */
async function setPeriod() {
  const [period, value] = rest;
  if (!config.DAY_PERIODS.includes(period)) throw new Error(`Say which part of the day: npm run pricing period ${config.DAY_PERIODS.join('|')} AMOUNT (or off)`);
  if (value === undefined) throw new Error(`Say an amount in naira, or off: npm run pricing period ${period} 4000`);
  const { settings } = await pricingClient.loadSettings();
  if (!settings.marketFloorOn) console.log('Note: the floor is off, so no premium applies until "npm run pricing floor on".');
  await save((s) => {
    const periodPremiums = { ...s.periodPremiums };
    if (value === 'off') {
      delete periodPremiums[period];
    } else {
      // 4000, or a range 1500-3000
      const [low, high = low] = String(value).split('-');
      periodPremiums[period] = { minNgn: number(low, 'the amount'), maxNgn: number(high, 'the top of the range') };
    }
    return { periodPremiums };
  }, (s) => s.periodPremiums[period] === undefined
    ? `The ${period} is back to the general premium (other app + ${naira(s.premiumNgn)}).`
    : `In the ${period} the floor is now the other app + ${premiumText(s, period)}.`);
}

/** "₦4,000", "₦1,500–₦3,000 (by traffic and demand)", or the general one. */
function premiumText(settings, period) {
  const r = settings.periodPremiums[period];
  if (!r) return `${naira(settings.premiumNgn)} (general)`;
  return r.maxNgn > r.minNgn ? `${naira(r.minNgn)}–${naira(r.maxNgn)} (by traffic and demand)` : naira(r.minNgn);
}

/**
 * The prices shown in the last DAYS, matched to the rides they became by the
 * trip's ends and half hour, by part of the day: how many became rides, found
 * a driver and finished, the premium carried, and how long a driver took.
 */
async function report() {
  const days = rest[0] ? number(rest[0], 'days') : 7;
  const since = new Date(Date.now() - days * 86_400_000);
  const [quotes, rides] = await Promise.all([
    prisma.pricingQuote.findMany({ where: { createdAt: { gte: since }, tripKey: { not: null } }, select: { tripKey: true, premiumNgn: true, premiumPosition: true, dayPeriod: true, suggestedFareNgn: true } }),
    prisma.ride.findMany({ where: { createdAt: { gte: since } }, select: { pickupLat: true, pickupLng: true, destLat: true, destLng: true, createdAt: true, matchedAt: true, status: true } }),
  ]);
  const p = (lat, lng) => `${lat.toFixed(5)},${lng.toFixed(5)}`;
  const rideByKey = new Map();
  for (const r of rides) {
    const bucket = Math.floor(r.createdAt.getTime() / (30 * 60_000));
    // A ride booked just after the half hour turned was quoted in the one before.
    for (const b of [bucket, bucket - 1]) rideByKey.set(`${p(r.pickupLat, r.pickupLng)}>${p(r.destLat, r.destLng)}@${b}`, r);
  }
  const seen = new Set();
  const rows = new Map(config.DAY_PERIODS.map((d) => [d, { quotes: 0, rides: 0, matched: 0, completed: 0, premium: [], toMatch: [] }]));
  for (const q of quotes) {
    if (seen.has(q.tripKey)) continue; // a trip asked about again in the half hour is one quote
    seen.add(q.tripKey);
    const row = rows.get(q.dayPeriod) ?? rows.get('night');
    row.quotes += 1;
    if (q.premiumNgn !== null) row.premium.push(Number(q.premiumNgn));
    const ride = rideByKey.get(q.tripKey);
    if (!ride) continue;
    row.rides += 1;
    if (ride.matchedAt) { row.matched += 1; row.toMatch.push((ride.matchedAt - ride.createdAt) / 60_000); }
    if (ride.status === 'COMPLETED') row.completed += 1;
  }
  const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');
  const mid = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
  console.log(`Prices shown in the last ${days} day${days === 1 ? '' : 's'}, matched to rides:`);
  console.table([...rows].map(([period, r]) => ({
    period, quotes: r.quotes, becameRides: `${r.rides} (${pct(r.rides, r.quotes)})`, foundDriver: pct(r.matched, r.rides), finished: pct(r.completed, r.rides),
    premium: mid(r.premium) === null ? '—' : naira(mid(r.premium)), minutesToDriver: mid(r.toMatch) === null ? '—' : mid(r.toMatch).toFixed(1),
  })));
  console.log('premium and minutes are the middle value. Quotes logged before the report existed have no trip key and are left out.');
}

/**
 * npm run pricing holiday [list | add DATE | remove DATE | restore DATE]: the
 * days priced as weekends. The calendar (fixed holidays, Easter, the Eids,
 * Mawlid, festive eves, days off in lieu) needs nothing; add a day declared on
 * the day (an Eid moved by the moon), remove a calendar guess that was wrong.
 */
async function holiday() {
  const [word, date] = rest;
  const { settings } = await pricingClient.loadSettings();
  config.setPricingSettings(settings);
  const checkDate = (d) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d ?? '') || new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) !== d) throw new Error('A Lagos date, like 2027-03-10');
    return d;
  };
  if (word === 'add') {
    const d = checkDate(date);
    return save((s) => ({ holidays: [...s.holidays, d], notHolidays: s.notHolidays.filter((x) => x !== d) }), () => `${d} is now priced as a weekend.`);
  }
  if (word === 'remove') {
    const d = checkDate(date);
    return save((s) => ({ holidays: s.holidays.filter((x) => x !== d), notHolidays: [...s.notHolidays, d] }), () => `${d} is now an ordinary day.`);
  }
  if (word === 'restore') {
    const d = checkDate(date);
    return save((s) => ({ holidays: s.holidays.filter((x) => x !== d), notHolidays: s.notHolidays.filter((x) => x !== d) }), () => `${d} is back to what the calendar says.`);
  }
  const today = config.lagosClock(new Date()).date;
  const list = config.upcomingHolidays(today, 400, settings.holidays, settings.notHolidays);
  console.log('Priced as weekends (the calendar, with the days added and removed here):');
  console.table(list.map((h) => ({ date: h.date, day: new Date(`${h.date}T12:00:00Z`).toLocaleDateString('en-NG', { weekday: 'short', timeZone: 'UTC' }), holiday: h.name })));
  if (settings.notHolidays.length) console.log(`Taken off the calendar: ${settings.notHolidays.join(', ')}`);
  console.log('Eid and Mawlid dates are the Umm al-Qura calendar: when the government declares a different day, "holiday add" it and "holiday remove" the guess.');
}

/** npm run pricing rain [on | off | now]: the rain lift, and the weather at each zone now. */
async function rain() {
  const word = rest[0];
  if (word === 'on' || word === 'off') return save(() => ({ rainOn: word === 'on' }), (s) => (s.rainOn ? `Rain prices: ON (×${s.rainLift}).` : 'Rain prices: off.'));
  const path = await import('node:path');
  const weather = require(path.join(process.cwd(), 'apps/api-gateway/dist/pricing/weather.js'));
  const { settings } = await pricingClient.loadSettings();
  config.setPricingSettings(settings);
  let readings;
  if (word === 'now') {
    if (!process.env.GOOGLE_MAPS_API_KEY) throw new Error('GOOGLE_MAPS_API_KEY is not set');
    // Read and kept like the job's pass; nothing shared through Redis from here.
    readings = await weather.measureWeather({ set: async () => undefined }, process.env.GOOGLE_MAPS_API_KEY);
    if (!readings.length) { console.log('No reading came back. Is the Weather API enabled for this Google key? https://console.cloud.google.com/apis/library/weather.googleapis.com'); return; }
  } else {
    readings = await pricingClient.latestWeather();
  }
  console.log(`Rain prices: ${settings.rainOn ? 'ON' : 'off'}, ×${settings.rainLift} in rain, ×${config.rainFactorOf({ rain: 'heavy' })} in heavy rain.`);
  if (!readings.length) { console.log('No weather read yet. "npm run pricing rain now" reads it.'); return; }
  console.table(readings.map((r) => ({ zone: r.zone, at: lagosTime(new Date(r.at)), rain: r.rain, mm: r.mm ?? '—', google: r.condition ?? '—', lift: `×${config.rainFactorOf({ rain: r.rain })}` })));
}

const onOff = (key, label) => () => {
  const word = rest[0];
  if (word !== 'on' && word !== 'off') throw new Error(`Say on or off: npm run pricing ${label} on`);
  return save(() => ({ [key]: word === 'on' }), (s) => `${label[0].toUpperCase()}${label.slice(1)} is now ${s[key] ? 'ON' : 'off'}.`);
};

/** "ON", "off", or "ON for outer only"; with lincRecentDays, where the lifts come from. */
function zonesSaid(s) {
  const zones = !s.lincZonesOn ? 'off' : s.lincZonesOnly ? `ON for ${s.lincZonesOnly.join(', ')} only` : 'ON';
  return typeof s.lincRecentDays !== 'number' || !s.lincZonesOn ? zones : `${zones}, from Linc's last ${s.lincRecentDays} days of prices where a zone has one`;
}

/**
 * npm run pricing linc [on | off | above N | sample KM MIN PRICE [at=…] | fit [save]]:
 * Linc as the guide (pricing.ts, lincOn). A price read off Linc is kept in
 * the settings; its figures are fitted from them all.
 */
async function linc() {
  const [word, ...args] = rest;
  const { settings } = await pricingClient.loadSettings();
  const f = settings.linc;
  const periodLift = (s) => config.lincPeriodLifts(settings).lifts[config.lincSlotOf(new Date(s.at))];
  const guess = (s, figures = f) => config.lincFareNgn(s.km, s.minutes, figures) * periodLift(s);
  if (word === 'on' || word === 'off') {
    return save(() => ({ lincOn: word === 'on' }), (s) => (s.lincOn
      ? `Prices now follow Linc: its price for the trip${s.lincAboveNgn ? ` ${s.lincAboveNgn > 0 ? '+' : '−'} ${naira(Math.abs(s.lincAboveNgn))}` : ''}, never under inDrive's high end. The flat extra and the margin are not added while this is on.`
      : 'Prices are back on inDrive + the premium, the extra and the margin.'));
  }
  if (word === 'night') {
    return save(() => ({ lincNightLift: Number(args[0]) }), (s) => `At night (22:00–05:00) Linc's price is now taken as ×${s.lincNightLift} its daytime one.`);
  }
  if (word === 'above') {
    return save(() => ({ lincAboveNgn: Number(args[0]) }), (s) => (s.lincAboveNgn === 0
      ? 'We now sit at Linc\'s price.'
      : `We now sit ${naira(Math.abs(s.lincAboveNgn))} ${s.lincAboveNgn > 0 ? 'above' : 'under'} Linc's price.`));
  }
  if (word === 'below') {
    // npm run pricing linc below 3   never more than 97% of Linc's price for the trip; linc below off
    const pct = args[0] === 'off' ? null : number(args[0], 'how far under Linc, in %');
    if (pct !== null && pct > 30) throw new Error('At most 30% under Linc: npm run pricing linc below 3');
    return save(() => ({ lincBelowPercent: pct }), (s) => (s.lincBelowPercent === null
      ? 'No price is held under Linc any more.'
      : `No price is now more than ${100 - s.lincBelowPercent}% of Linc's price for the trip (${s.lincBelowPercent}% under it${s.lincBonusPercent > 0 ? ', against Linc before its bonus' : ', against the price Linc shows'}).`));
  }
  if (word === 'percent') {
    // npm run pricing linc percent 8 12   aim 8% over Linc, the ceiling never under 12% over it
    const [aim, most] = args.map(Number);
    if (!Number.isFinite(aim)) throw new Error('Say how far over Linc to aim, and the most: npm run pricing linc percent 8 12');
    return save(() => ({ lincAbovePercent: aim, ...(Number.isFinite(most) ? { lincMaxAbovePercent: most } : {}) }), (s) => `We now aim ${s.lincAbovePercent}% over Linc's price${s.lincMaxAbovePercent !== null ? `, and the ceiling is never under ${s.lincMaxAbovePercent}% over it` : ''}. Never under inDrive's high end.`);
  }
  if (word === 'bonus') {
    // npm run pricing linc bonus 10 1000   Linc's prices are saved as shown; we price against them before its 10% bonus (at most ₦1,000)
    // npm run pricing linc bonus off       against the price as shown
    const [pct, cap] = args[0] === 'off' ? [0, undefined] : args.map(Number);
    if (!Number.isFinite(pct)) throw new Error('Say Linc\'s bonus and its most: npm run pricing linc bonus 10 1000 (or: linc bonus off)');
    return save(() => ({ lincBonusPercent: pct, ...(Number.isFinite(cap) ? { lincBonusCapNgn: cap } : {}) }), (s) => (s.lincBonusPercent > 0
      ? `Linc's price for a trip is now its price before its ${s.lincBonusPercent}% bonus (at most ${naira(s.lincBonusCapNgn)}): ₦3,420 shown is ${naira(Math.round(config.lincFullPriceNgn(3420, s)))}. Prices saved stay as Linc shows them.`
      : 'Linc\'s price for a trip is now the price it shows, after its bonus.'));
  }
  if (word === 'sample') {
    const [km, minutes, price] = args.slice(0, 3).map(Number);
    if (!(km > 0) || !(minutes > 0) || !(price > 0)) throw new Error('Say the trip and the price: npm run pricing linc sample 14 27 7400 [at=2026-10-26T13:10]');
    const atWord = args.find((w) => w.startsWith('at='));
    const at = atWord ? seenAt(atWord.slice(3)) : new Date();
    // Its zone: short, central, island or outer (by its km alone when not said: under 8 km short, else central).
    const zone = args.slice(3).find((w) => config.LINC_ZONES.includes(w));
    const row = { km, minutes, priceNgn: price, at: at.toISOString(), ...(zone ? { zone } : {}) };
    await save((s) => ({ lincSamples: [...s.lincSamples, row] }), () => `Saved: Linc charged ${naira(price)} for ${km} km in ${minutes} minutes (${config.lincSampleZone(row)}).`);
    console.log(`Its figures would have said ${naira(guess(row))}. "npm run pricing linc fit" shows what all ${settings.lincSamples.length + 1} prices give.`);
    return;
  }
  if (word === 'zones' && (args[0] === 'on' || args[0] === 'off') && args.length === 1) {
    // on: every zone (the list cleared); off: none.
    return save(() => ({ lincZonesOn: args[0] === 'on', lincZonesOnly: null }), (s) => (s.lincZonesOn ? 'Linc\'s price now follows its zone lifts (short, central, island, outer).' : 'Linc\'s price no longer looks at the zone.'));
  }
  if (word === 'zones' && args.length > 0 && args.every((z) => config.LINC_ZONES.includes(z))) {
    // "linc zones outer" (or "outer island"): only those zones' lifts; every other zone as with zones off.
    const only = config.lincZoneListFrom(args);
    return save(() => ({ lincZonesOn: true, lincZonesOnly: only }), (s) => `Linc's price now follows the zone lift of ${s.lincZonesOnly.join(', ')} only; the other zones as with zones off.`);
  }
  if (word === 'recent') {
    // npm run pricing linc recent 14   each zone's lift from Linc's last 14 days of prices where it has one; linc recent off
    const days = args[0] === 'off' ? null : Number(args[0]);
    if (args.length !== 1 || (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 90))) throw new Error('Say the days (1 to 90) or off: npm run pricing linc recent 14');
    return save(() => ({ lincRecentDays: days }), (s) => (s.lincRecentDays === null
      ? 'Every Linc price counts the same again for the zone lifts.'
      : `Each zone's lift now comes from Linc's last ${s.lincRecentDays} days of prices (back from the newest saved) where the zone has one; the others from all its prices.`));
  }
  if (word === 'zones' && args.length > 0) throw new Error(`Say on, off, or the zones to use (${config.LINC_ZONES.join(', ')}): npm run pricing linc zones outer`);
  if (word === 'samples' && args[0] === 'builtin') {
    // The prices in the code, each with its zone, in place of the saved ones (saved before zones existed).
    return save(() => ({ lincSamples: [...config.LINC_SAMPLES_SEEN] }), (s) => `Linc's prices are now the ${s.lincSamples.length} built in, each with its zone. "npm run pricing linc fit km" next.`);
  }
  if (word === 'fit') {
    // "linc fit km": base + per km only (Linc barely charges for time in traffic).
    const byKm = args.includes('km');
    const fitted = config.fitLincFigures(settings.lincSamples, settings.lincNightLift, { minutes: !byKm });
    if (!fitted) { console.log(`Not enough to fit from: ${settings.lincSamples.length} Linc prices (3 at least, of different trips).`); return; }
    console.log(`From ${settings.lincSamples.length} Linc prices: ${naira(fitted.baseNgn)} + ${naira(fitted.perKmNgn)} a km + ${naira(fitted.perMinuteNgn)} a minute (now ${naira(f.baseNgn)} + ${naira(f.perKmNgn)} + ${naira(f.perMinuteNgn)}).`);
    console.table(settings.lincSamples.slice(-15).map((s) => ({ seen: lagosTime(new Date(s.at)), km: s.km, min: s.minutes, linc: naira(s.priceNgn), 'figures now': naira(guess(s)), 'these figures': naira(guess(s, fitted)) })));
    if (!args.includes('save')) { console.log(`Nothing saved. "npm run pricing linc fit${byKm ? ' km' : ''} save" to use them.`); return; }
    return save(() => ({ linc: fitted }), () => 'Saved Linc\'s figures.');
  }
  console.log(`Linc as the guide: ${settings.lincOn ? 'ON' : 'off'}  (npm run pricing linc on|off)`);
  console.log(`Linc's figures: ${naira(f.baseNgn)} + ${naira(f.perKmNgn)} a km + ${naira(f.perMinuteNgn)} a minute; we sit ${settings.lincAboveNgn === 0 ? 'at its price' : `${naira(Math.abs(settings.lincAboveNgn))} ${settings.lincAboveNgn > 0 ? 'above' : 'under'} it`} (linc above N).`);
  console.log(`Aim over Linc: ${settings.lincAbovePercent}%${settings.lincMaxAbovePercent !== null ? `, at most ${settings.lincMaxAbovePercent}% (the ceiling is never under it)` : ''}  (npm run pricing linc percent 8 12)`);
  console.log(`Linc's bonus: ${settings.lincBonusPercent > 0 ? `${settings.lincBonusPercent}%, at most ${naira(settings.lincBonusCapNgn)}: we price against Linc before its bonus` : 'off: we price against the price Linc shows'}  (npm run pricing linc bonus 10 1000 | off)`);
  const { lifts, counts } = config.lincPeriodLifts(settings);
  console.log(`By the time of day, learned from its prices (${config.LINC_PERIOD_MIN_PRICES} different trips needed in a part of the day; until then ×1, ×${settings.lincNightLift} at night):`);
  console.table(['weekday', 'weekend'].map((day) => Object.fromEntries([['day', day], ...config.DAY_PERIODS.map((p) => [p, `×${lifts[`${day}-${p}`]} (${counts[`${day}-${p}`]})`])])));
  const zones = config.lincZoneLifts(settings);
  console.log(`Zones: ${zonesSaid(settings)}  (npm run pricing linc zones on|off|outer)`);
  console.log(`By zone, learned from its prices (${config.LINC_ZONE_MIN_PRICES} needed in a zone${typeof settings.lincRecentDays === 'number' ? `, 1 in a zone's last ${settings.lincRecentDays} days` : ''}; until then ×1; short = under ${config.LINC_SHORT_KM} km):`);
  console.table([Object.fromEntries(config.LINC_ZONES.map((z) => [z, `×${zones.lifts[z]} (${zones.counts[z]}${zones.recent[z] ? ' recent' : ''})${config.lincZoneUsed(settings, z) ? '' : ', not used'}`]))]);
  console.log(`Never under inDrive's high end (×${settings.marketHigh} our inDrive guess); our own live surge and rain move it too.`);
  console.table(settings.lincSamples.slice(-10).map((s) => ({ seen: lagosTime(new Date(s.at)), km: s.km, min: s.minutes, linc: naira(s.priceNgn), 'its figures say': naira(guess(s)) })));
}

const commands = {
  floor: onOff('marketFloorOn', 'floor'),
  traffic: onOff('trafficOn', 'traffic'),
  demand: onOff('demandOn', 'demand'),
  areas,
  area: setArea,
  'area-fit': areaFit,
  sample,
  samples,
  fit,
  trials: () => save(() => ({ trialShare: number(rest[0], 'the share') }), (s) => (s.trialShare > 0 ? `${Math.round(s.trialShare * 100)} trips in 100 are now shown a trial price.` : 'No more trial prices.')),
  status,
  quotes: () => quotes(15),
  'model-on': () => model(true),
  'model-off': () => model(false),
  discount: () => save(() => ({ maxDiscountNgn: number(rest[0], 'the discount') }), (s) => `The model may now take off at most ${naira(s.maxDiscountNgn)}.`),
  closest: () => save(() => ({ modelPremiumNgn: number(rest[0], 'the amount') }), (s) => `A model price now stays at least ${naira(s.modelPremiumNgn)} above the other app.`),
  gap: () => save(() => ({ minOfferGapNgn: number(rest[0], 'the gap') }), (s) => s.minOfferGapNgn > 0 ? `A rider's minimum offer is now the suggested price less ${naira(s.minOfferGapNgn)}.` : 'The minimum offer is back to the older rule: a tenth off, and no more than the premium.'),
  premium: () => save(() => ({ premiumNgn: number(rest[0], 'the premium') }), (s) => `The floor is now the other app + ${naira(s.premiumNgn)}.`),
  curve,
  surge,
  holiday,
  rain,
  simulate,
  margin: () => save(() => ({ marginPercent: number(rest[0], 'the margin in %') }), (s) => (s.marginPercent > 0
    ? `Every price now has ${s.marginPercent}% of the other app's fare on top (with the flat ${naira(s.extraNgn)}): it grows as the fare grows.`
    : 'No percentage margin any more (the flat extra stays).')),
  ceiling: () => save(() => ({ ceilingAboveNgn: rest[0] === 'off' ? null : number(rest[0], 'the ceiling') }), (s) => (s.ceilingAboveNgn === null
    ? 'No ceiling any more: the lifts may stack again.'
    : `No price is now more than ${naira(s.ceilingAboveNgn)} over the higher of Linc and inDrive for the trip.`)),
  extra: () => save(() => ({ extraNgn: number(rest[0], 'the extra') }), (s) => (s.extraNgn > 0
    ? `Every price now has ${naira(s.extraNgn)} on top, after everything else is worked out.`
    : 'No extra on top any more.')),
  lift: () => save(() => ({ liftCap: number(rest[0], 'the lift') }), (s) => (s.liftCap <= 1
    ? 'Traffic and a busy area now move a price only inside the premium: never past the other app + the premium.'
    : `Traffic and a busy area may now lift a price to ${s.liftCap}× the floor.`)),
  period: setPeriod,
  report,
  indrive,
  try: tryTrip,
  linc,
  outer: async () => {
    const [word, value] = rest;
    if (word === 'cap') {
      const cap = value === 'off' ? null : number(value, 'the cap');
      if (cap !== null && !(cap >= 2000 && cap <= 200000)) throw new Error('Say the cap in naira, ₦2,000 to ₦200,000: npm run pricing outer cap 17000');
      return save(() => ({ outerCapNgn: cap }), (s) => (s.outerCapNgn === null
        ? 'No cap on outer-area trips any more.'
        : `A trip touching ${s.outerCapAreas.join(', ')} (not ${s.outerCapExceptAreas.join(', ') || 'none'}) is now never suggested above ${naira(s.outerCapNgn)}.`));
    }
    if (word === 'areas') {
      const keys = String(value ?? '').split(',').map((k) => k.trim()).filter(Boolean);
      const known = new Set(config.PRICING_AREAS.map((a) => a.key));
      const unknown = keys.filter((k) => !known.has(k));
      if (!keys.length || unknown.length) throw new Error(`Say the areas, comma-separated, from: ${[...known].join(', ')}${unknown.length ? ` (not known: ${unknown.join(', ')})` : ''}`);
      const { settings: current } = await pricingClient.loadSettings();
      const kept = keys.filter((k) => current.outerCapExceptAreas.includes(k));
      if (kept.length) console.log(`Note: ${kept.join(', ')} ${kept.length === 1 ? 'is' : 'are'} kept out of the cap (a trip touching it is never capped), so listing it changes nothing.`);
      return save(() => ({ outerCapAreas: keys }), (s) => `The outer cap is now for: ${s.outerCapAreas.join(', ')}.`);
    }
    throw new Error('npm run pricing outer cap 17000 | outer cap off | outer areas ikorodu,alimosho,ajah,ibeju-lekki,badagry');
  },
  raise: async () => {
    // npm run pricing raise 10   every price up 10% (Timi, 17 Dec 2026); raise 0 to switch it off
    const pct = rest[0] === 'off' ? 0 : number(rest[0], 'the raise, in %');
    if (!(pct >= 0 && pct <= 50)) throw new Error('Say the raise in %, 0 to 50: npm run pricing raise 10 (0: off)');
    return save(() => ({ raisePercent: pct }), (s) => (s.raisePercent > 0
      ? `Every price is now up ${s.raisePercent}%, after every other rule: ₦10,000 shows as ${naira(Math.ceil(Math.round(10000 * (1 + s.raisePercent / 100) * 100) / 100 / 50) * 50)}, the minimum ${naira(Math.ceil(Math.round(config.MIN_FARE_NGN * (1 + s.raisePercent / 100) * 100) / 100 / 50) * 50)}. The lowest offer and the top bid move with it.`
      : 'No raise: prices are back to the rules alone.'));
  },
  short: async () => {
    // npm run pricing short 30 8 14        what short trips would cost with +30% under 8 km, fading out by 14 km
    // npm run pricing short 30 8 14 save   use it (Timi, 21 Dec 2026); short 0 save to switch it off
    const words = rest.filter((w) => w !== 'save');
    const saving = rest.includes('save');
    const { settings } = await pricingClient.loadSettings();
    if (words.length === 0) {
      console.log(settings.shortRaisePercent > 0
        ? `Short trips are up ${settings.shortRaisePercent}% under ${settings.shortRaiseKm} km, fading to nothing by ${settings.shortRaiseEndKm} km.`
        : 'No short-trip raise. Try: npm run pricing short 30 8 14');
      return;
    }
    const pct = words[0] === 'off' ? 0 : number(words[0], 'the raise, in %');
    if (!(pct >= 0 && pct <= 100)) throw new Error('Say the raise in %, 0 to 100: npm run pricing short 30 8 14');
    const fullKm = words[1] === undefined ? settings.shortRaiseKm : number(words[1], 'the km under which the full raise applies');
    const endKm = words[2] === undefined ? Math.max(settings.shortRaiseEndKm, fullKm) : number(words[2], 'the km by which the raise has faded out');
    if (!(fullKm >= 1 && fullKm <= 30)) throw new Error('Say the km between 1 and 30: npm run pricing short 30 8 14');
    if (!(endKm >= fullKm && endKm <= 40)) throw new Error(`The km it fades out by must be ${fullKm} to 40: npm run pricing short ${pct} ${fullKm} ${Math.min(40, fullKm + 4)}`);
    const change = { shortRaisePercent: pct, shortRaiseKm: fullKm, shortRaiseEndKm: endKm };
    const before = config.normalizePricingSettings({ ...settings, shortRaisePercent: 0 });
    const after = config.normalizePricingSettings({ ...settings, ...change });
    // Lagos, clear road: about 2.5 minutes a km plus 4 to get going.
    const minutesFor = (km) => Math.round(km * 2.5 + 4);
    const quote = (s, km) => {
      config.setPricingSettings(s);
      return config.calculateSuggestedFare(km, { durationSeconds: minutesFor(km) * 60, trafficRatio: 1 });
    };
    const kms = [...new Set([1, 2, 3, 4, 5, 6, 7, fullKm, (fullKm + endKm) / 2, endKm, endKm + 2, 15.5].map((k) => Math.round(k * 10) / 10))].sort((a, b) => a - b);
    console.log(`Short trips +${pct}% under ${fullKm} km, fading to nothing by ${endKm} km, priced now on a clear road:`);
    console.table(kms.map((km) => {
      const was = quote(before, km); const now = quote(after, km);
      return { km, minutes: minutesFor(km), was: naira(was.suggestedFareNgn), now: naira(now.suggestedFareNgn), up: was.suggestedFareNgn ? `${Math.round((now.suggestedFareNgn / was.suggestedFareNgn - 1) * 100)}%` : '—', lowestOfferWas: naira(was.minOfferNgn), lowestOfferNow: naira(now.minOfferNgn), topBidNow: naira(now.maxOfferNgn) };
    }));
    // A longer trip must never show less than a shorter one because of this: walk every 100 m and compare the drops.
    let worst = null;
    for (let km = 0.5; km <= endKm + 3; km = Math.round((km + 0.1) * 10) / 10) {
      const next = Math.round((km + 0.1) * 10) / 10;
      const dropAfter = quote(after, km).suggestedFareNgn - quote(after, next).suggestedFareNgn;
      const dropBefore = quote(before, km).suggestedFareNgn - quote(before, next).suggestedFareNgn;
      // One ₦50 step is rounding (the old price flat for a stretch while the raise fades); more is a real cliff.
      if (dropAfter > Math.max(50, dropBefore) && (!worst || dropAfter > worst.drop)) worst = { km, next, drop: dropAfter };
    }
    config.setPricingSettings(settings);
    if (worst) console.log(`Careful: ${worst.next} km would show ${naira(worst.drop)} less than ${worst.km} km. Fade it out over more km (e.g. npm run pricing short ${pct} ${fullKm} ${Math.min(40, endKm + 3)}).`);
    else console.log('A longer trip never shows less than a shorter one because of this (beyond one ₦50 rounding step).');
    if (!saving) { console.log(`Nothing saved. To use it: npm run pricing short ${pct} ${fullKm} ${endKm} save`); return; }
    return save(() => change, (s) => (s.shortRaisePercent > 0
      ? `Short trips are now up ${s.shortRaisePercent}% under ${s.shortRaiseKm} km, fading to nothing by ${s.shortRaiseEndKm} km. The lowest offer and the top bid sit around the new price.`
      : 'No short-trip raise: short trips are priced as before.'));
  },
  long: async () => {
    // npm run pricing long 25 10        what trips would cost with +25% from 10 km up (Timi, 22 Dec 2026)
    // npm run pricing long 25 10 8      the same, fading in from 8 km so 9.9 km is not far cheaper than 10 km
    // add save to use it; long 0 save to switch it off
    const words = rest.filter((w) => w !== 'save');
    const saving = rest.includes('save');
    const { settings } = await pricingClient.loadSettings();
    const said = (s) => `${s.longRaisePercent}% from ${s.longRaiseKm} km${s.longRaiseStartKm < s.longRaiseKm ? `, fading in from ${s.longRaiseStartKm} km` : ''}`;
    if (words.length === 0) {
      console.log(settings.longRaisePercent > 0 ? `Long trips are up ${said(settings)}.` : 'No long-trip raise. Try: npm run pricing long 25 10');
      return;
    }
    const pct = words[0] === 'off' ? 0 : number(words[0], 'the raise, in %');
    if (!(pct >= 0 && pct <= 100)) throw new Error('Say the raise in %, 0 to 100: npm run pricing long 25 10');
    const fullKm = words[1] === undefined ? settings.longRaiseKm : number(words[1], 'the km from which the full raise applies');
    const startKm = words[2] === undefined ? fullKm : number(words[2], 'the km it starts fading in from');
    if (!(fullKm >= 1 && fullKm <= 60)) throw new Error('Say the km between 1 and 60: npm run pricing long 25 10');
    if (!(startKm >= 0 && startKm <= fullKm)) throw new Error(`The km it fades in from must be 0 to ${fullKm}: npm run pricing long ${pct} ${fullKm} ${Math.max(0, fullKm - 2)}`);
    const change = { longRaisePercent: pct, longRaiseKm: fullKm, longRaiseStartKm: startKm };
    const before = config.normalizePricingSettings({ ...settings, longRaisePercent: 0 });
    const after = config.normalizePricingSettings({ ...settings, ...change });
    // Lagos, clear road: about 2.5 minutes a km plus 4 to get going.
    const minutesFor = (km) => Math.round(km * 2.5 + 4);
    const quote = (s, km) => {
      config.setPricingSettings(s);
      return config.calculateSuggestedFare(km, { durationSeconds: minutesFor(km) * 60, trafficRatio: 1 });
    };
    const kms = [...new Set([5, startKm - 1, startKm, (startKm + fullKm) / 2, fullKm - 0.1, fullKm, fullKm + 0.8, 12, 14, 15.5, 20, 25, 30].filter((k) => k > 0).map((k) => Math.round(k * 10) / 10))].sort((a, b) => a - b);
    console.log(`Long trips +${said(after)}, priced now on a clear road (the outer-area cap still holds):`);
    console.table(kms.map((km) => {
      const was = quote(before, km); const now = quote(after, km);
      return { km, minutes: minutesFor(km), was: naira(was.suggestedFareNgn), now: naira(now.suggestedFareNgn), up: was.suggestedFareNgn ? `${Math.round((now.suggestedFareNgn / was.suggestedFareNgn - 1) * 100)}%` : '—', lowestOfferNow: naira(now.minOfferNgn), topBidNow: naira(now.maxOfferNgn) };
    }));
    // The biggest jump between two trips 100 m apart: a long one, and a rider pays it for going 100 m further.
    let jump = null;
    for (let km = 1; km <= fullKm + 3; km = Math.round((km + 0.1) * 10) / 10) {
      const next = Math.round((km + 0.1) * 10) / 10;
      const step = quote(after, next).suggestedFareNgn - quote(after, km).suggestedFareNgn;
      if (!jump || step > jump.step) jump = { km, next, step };
    }
    config.setPricingSettings(settings);
    if (jump && jump.step > 300) console.log(`Note: ${jump.next} km shows ${naira(jump.step)} more than ${jump.km} km. To smooth it, fade it in: npm run pricing long ${pct} ${fullKm} ${Math.max(0, fullKm - 2)}`);
    if (!saving) { console.log(`Nothing saved. To use it: npm run pricing long ${pct} ${fullKm}${startKm < fullKm ? ` ${startKm}` : ''} save`); return; }
    return save(() => change, (s) => (s.longRaisePercent > 0
      ? `Long trips are now up ${said(s)}. The lowest offer and the top bid sit around the new price.`
      : 'No long-trip raise: long trips are priced as before.'));
  },
  cut: async () => {
    // npm run pricing cut 25 10 6     medium and long trips 25% under today (Timi, 26 Dec 2026), short ones untouched
    // npm run pricing cut far 5 25 20 from 25 km the cut is 5% instead (fading over from 20 km): very long trips at inDrive
    // add save to use it; cut 0 save to switch it all off, cut far off save for the far part only
    const words = rest.filter((w) => w !== 'save');
    const saving = rest.includes('save');
    const { settings } = await pricingClient.loadSettings();
    const farSaid = (s) => (s.longCutFarPercent === null ? '' : `; from ${s.longCutFarKm} km ${s.longCutFarPercent}%${s.longCutFarStartKm < s.longCutFarKm ? ` (changing over from ${s.longCutFarStartKm} km)` : ''}`);
    const said = (s) => `${s.longCutPercent}% off from ${s.longCutKm} km${s.longCutStartKm < s.longCutKm ? `, fading in from ${s.longCutStartKm} km` : ''}${farSaid(s)}`;
    if (words.length === 0) { console.log(settings.longCutPercent > 0 ? `Medium and long trips: ${said(settings)}.` : 'No cut on medium and long trips. Try: npm run pricing cut 25 10 6'); return; }
    let change; let again;
    if (words[0] === 'far') {
      if (words[1] === 'off') { change = { longCutFarPercent: null }; again = 'cut far off'; } else {
        const far = number(words[1], 'the cut for very long trips, in %');
        if (!(far >= 0 && far <= 90)) throw new Error('Say the cut in %, 0 to 90: npm run pricing cut far 5 25 20');
        const farKm = words[2] === undefined ? settings.longCutFarKm : number(words[2], 'the km from which it applies');
        const farStart = words[3] === undefined ? Math.min(settings.longCutFarStartKm, farKm) : number(words[3], 'the km it changes over from');
        if (!(farKm >= 1 && farKm <= 100)) throw new Error('Say the km between 1 and 100: npm run pricing cut far 5 25 20');
        if (!(farStart >= 0 && farStart <= farKm)) throw new Error(`The km it changes over from must be 0 to ${farKm}: npm run pricing cut far ${far} ${farKm} ${Math.max(0, farKm - 5)}`);
        change = { longCutFarPercent: far, longCutFarKm: farKm, longCutFarStartKm: farStart };
        again = `cut far ${far} ${farKm} ${farStart}`;
      }
    } else {
      const pct = words[0] === 'off' ? 0 : number(words[0], 'the cut, in %');
      if (!(pct >= 0 && pct <= 90)) throw new Error('Say the cut in %, 0 to 90: npm run pricing cut 25 10 6');
      const fullKm = words[1] === undefined ? settings.longCutKm : number(words[1], 'the km from which the full cut applies');
      const startKm = words[2] === undefined ? Math.min(settings.longCutStartKm, fullKm) : number(words[2], 'the km it starts fading in from');
      if (!(fullKm >= 1 && fullKm <= 60)) throw new Error('Say the km between 1 and 60: npm run pricing cut 25 10 6');
      if (!(startKm >= 0 && startKm <= fullKm)) throw new Error(`The km it fades in from must be 0 to ${fullKm}: npm run pricing cut ${pct} ${fullKm} ${Math.max(0, fullKm - 4)}`);
      change = { longCutPercent: pct, longCutKm: fullKm, longCutStartKm: startKm };
      again = `cut ${pct} ${fullKm} ${startKm}`;
    }
    const before = config.normalizePricingSettings(settings);
    const after = config.normalizePricingSettings({ ...settings, ...change });
    const minutesFor = (km) => Math.round(km * 2.5 + 4);
    const places = [['Yaba', { lat: 6.5095, lng: 3.3711 }], ...['alimosho', 'ikorodu'].map((k) => { const a = config.PRICING_AREAS.find((x) => x.key === k); return [a.name, { lat: a.center[0], lng: a.center[1] }]; })];
    const quote = (s, km, origin) => { config.setPricingSettings(s); return config.calculateSuggestedFare(km, { durationSeconds: minutesFor(km) * 60, trafficRatio: 1, origin }); };
    const kms = [3, 5, after.longCutStartKm, after.longCutKm, 13.7, 16.4, 20.6, after.longCutFarStartKm, after.longCutFarKm, 34.5, 45, 55, 80];
    console.log(`Medium and long trips ${said(after)}, priced now on a clear road (inDrive: the band's inDrive price for the trip):`);
    console.table(places.flatMap(([name, origin]) => kms.filter((k, i, a) => k > 0 && a.indexOf(k) === i).sort((x, y) => x - y).map((km) => {
      const was = quote(before, km, origin); const now = quote(after, km, origin);
      const ind = now.indriveBandNgn;
      return { from: name, km: Math.round(km * 10) / 10, inDrive: naira(ind), was: naira(was.suggestedFareNgn), now: naira(now.suggestedFareNgn), nowVsInDrive: ind ? `${now.suggestedFareNgn >= ind ? '+' : ''}${Math.round((now.suggestedFareNgn / ind - 1) * 100)}%` : '—', lowestOfferNow: naira(now.minOfferNgn), topBidNow: naira(now.maxOfferNgn) };
    })));
    // A longer trip must never show less than a shorter one because of a fade: walk every 100 m and compare.
    let worst = null;
    for (const [name, origin] of places) {
      let top = 0; let topKm = 0;
      for (let km = 1; km <= Math.max(after.longCutKm, after.longCutFarKm) + 25; km = Math.round((km + 0.1) * 10) / 10) {
        const p = quote(after, km, origin).suggestedFareNgn;
        if (top - p > (worst?.drop ?? 50)) worst = { name, km, p, topKm, top, drop: top - p };
        if (p > top) { top = p; topKm = km; }
      }
    }
    config.setPricingSettings(settings);
    console.log(worst ? `Note: from ${worst.name}, ${worst.km} km shows ${naira(worst.p)}, ${naira(worst.drop)} under ${worst.topKm} km's ${naira(worst.top)}. Fade it in over more km.` : 'A longer trip never shows more than ₦50 less than a shorter one (Yaba, Alimosho, Ikorodu, every 100 m).');
    if (!saving) { console.log(`Nothing saved. To use it: npm run pricing ${again} save`); return; }
    return save(() => change, (s) => (s.longCutPercent > 0 ? `Medium and long trips now: ${said(s)}. The lowest offer and the top bid sit around the new price.` : 'No cut on medium and long trips: priced as before.'));
  },
  drop: async () => {
    // npm run pricing drop 20 30 20   trips from 30 km 20% cheaper than today, fading in from 20 km (Timi, 27 Dec 2026)
    // add save to use it; drop 0 save to switch it off
    const words = rest.filter((w) => w !== 'save');
    const saving = rest.includes('save');
    const { settings } = await pricingClient.loadSettings();
    const said = (s) => `${s.longDropPercent}% cheaper from ${s.longDropKm} km${s.longDropStartKm < s.longDropKm ? `, fading in from ${s.longDropStartKm} km` : ''}`;
    if (words.length === 0) { console.log(settings.longDropPercent > 0 ? `Long trips: ${said(settings)}.` : 'No drop on long trips. Try: npm run pricing drop 20 30 20'); return; }
    const pct = words[0] === 'off' ? 0 : number(words[0], 'the drop, in %');
    if (!(pct >= 0 && pct <= 90)) throw new Error('Say the drop in %, 0 to 90: npm run pricing drop 20 30 20');
    const fullKm = words[1] === undefined ? settings.longDropKm : number(words[1], 'the km from which the full drop applies');
    const startKm = words[2] === undefined ? Math.min(settings.longDropStartKm, fullKm) : number(words[2], 'the km it fades in from');
    if (!(fullKm >= 1 && fullKm <= 100)) throw new Error('Say the km between 1 and 100: npm run pricing drop 20 30 20');
    if (!(startKm >= 0 && startKm <= fullKm)) throw new Error(`The km it fades in from must be 0 to ${fullKm}: npm run pricing drop ${pct} ${fullKm} ${Math.max(0, fullKm - 10)}`);
    const change = { longDropPercent: pct, longDropKm: fullKm, longDropStartKm: startKm };
    const before = config.normalizePricingSettings({ ...settings, longDropPercent: 0 });
    const after = config.normalizePricingSettings({ ...settings, ...change });
    const minutesFor = (km) => Math.round(km * 2.5 + 4);
    const places = [['Yaba', { lat: 6.5095, lng: 3.3711 }], ...['alimosho', 'ikorodu'].map((k) => { const a = config.PRICING_AREAS.find((x) => x.key === k); return [a.name, { lat: a.center[0], lng: a.center[1] }]; })];
    const quote = (s, km, origin) => { config.setPricingSettings(s); return config.calculateSuggestedFare(km, { durationSeconds: minutesFor(km) * 60, trafficRatio: 1, origin }); };
    const kms = [10, 15, after.longDropStartKm, 25, after.longDropKm, 35, 40, 45, 55, 70];
    console.log(`Long trips ${said(after)}, priced now on a clear road (inDrive: the band's inDrive price for the trip):`);
    console.table(places.flatMap(([name, origin]) => kms.filter((k, i, a) => k > 0 && a.indexOf(k) === i).sort((x, y) => x - y).map((km) => {
      const was = quote(before, km, origin); const now = quote(after, km, origin);
      const ind = now.indriveBandNgn;
      return { from: name, km, inDrive: naira(ind), today: naira(was.suggestedFareNgn), now: naira(now.suggestedFareNgn), change: was.suggestedFareNgn ? `${Math.round((now.suggestedFareNgn / was.suggestedFareNgn - 1) * 100)}%` : '—', nowVsInDrive: ind ? `${now.suggestedFareNgn >= ind ? '+' : ''}${Math.round((now.suggestedFareNgn / ind - 1) * 100)}%` : '—', topBidNow: naira(now.maxOfferNgn) };
    })));
    // A longer trip must never show less than a shorter one because of the fade: walk every 100 m and compare.
    let worst = null;
    for (const [name, origin] of places) {
      let top = 0; let topKm = 0;
      for (let km = 1; km <= after.longDropKm + 25; km = Math.round((km + 0.1) * 10) / 10) {
        const p = quote(after, km, origin).suggestedFareNgn;
        if (top - p > (worst?.drop ?? 50)) worst = { name, km, p, topKm, top, drop: top - p };
        if (p > top) { top = p; topKm = km; }
      }
    }
    config.setPricingSettings(settings);
    console.log(worst ? `Note: from ${worst.name}, ${worst.km} km shows ${naira(worst.p)}, ${naira(worst.drop)} under ${worst.topKm} km's ${naira(worst.top)}. Fade it in over more km: npm run pricing drop ${pct} ${fullKm} ${Math.max(0, startKm - 5)}` : 'A longer trip never shows more than ₦50 less than a shorter one (Yaba, Alimosho, Ikorodu, every 100 m).');
    if (!saving) { console.log(`Nothing saved. To use it: npm run pricing drop ${pct} ${fullKm} ${startKm} save`); return; }
    return save(() => change, (s) => (s.longDropPercent > 0 ? `Long trips now: ${said(s)}. The lowest offer and the top bid sit around the new price.` : 'No drop on long trips: priced as before.'));
  },
  bid: async () => {
    // npm run pricing bid cap 25     drivers may bid at most 25% over the price the rider was shown (Timi, 27 Dec 2026)
    // add save to use it; bid cap off save for the old ceiling. A rider's own higher price can always be taken.
    const words = rest.filter((w) => w !== 'save');
    const saving = rest.includes('save');
    if (words[0] !== 'cap') throw new Error('npm run pricing bid cap 25 [save] | bid cap off save');
    const { settings } = await pricingClient.loadSettings();
    const said = (s) => (s.driverBidCapPercent === null ? 'the old ceiling (150% of the recommended rate)' : `${s.driverBidCapPercent}% over the price the rider was shown`);
    if (words[1] === undefined) { console.log(`Driver top bid: ${said(settings)}.`); return; }
    const cap = words[1] === 'off' ? null : number(words[1], 'the cap, in %');
    if (cap !== null && !(cap >= 0 && cap <= 200)) throw new Error('Say the cap in %, 0 to 200: npm run pricing bid cap 25');
    const before = config.normalizePricingSettings({ ...settings, driverBidCapPercent: null });
    const after = config.normalizePricingSettings({ ...settings, driverBidCapPercent: cap });
    const minutesFor = (km) => Math.round(km * 2.5 + 4);
    const quote = (s, km) => { config.setPricingSettings(s); const q = config.calculateSuggestedFare(km, { durationSeconds: minutesFor(km) * 60, trafficRatio: 1 }); return { ...q, rates: config.rateLimitsPerKmNgn(q.suggestedFareNgn, km) }; };
    console.log(`Driver top bid: ${said(after)}. Priced now from Yaba on a clear road:`);
    console.table([3, 5, 8, 12, 16, 20, 25, 30, 40, 55].map((km) => {
      const was = quote(before, km); const now = quote(after, km);
      return { km, shown: naira(now.suggestedFareNgn), topBidToday: naira(was.maxOfferNgn), topBidNow: naira(now.maxOfferNgn), over: `+${Math.round((now.maxOfferNgn / now.suggestedFareNgn - 1) * 100)}%`, topRatePerKmNow: naira(now.rates?.maxRateNgn) };
    }));
    config.setPricingSettings(settings);
    if (!saving) { console.log(`Nothing saved. To use it: npm run pricing bid cap ${cap === null ? 'off' : cap} save`); return; }
    return save(() => ({ driverBidCapPercent: cap }), (s) => `Driver top bid now: ${said(s)}. A rider's own higher price can still be taken.`);
  },
  taper: async () => {
    // npm run pricing taper 30 40        what real trips of the last 14 days would show (Timi, 26 Dec 2026: "don't cap")
    // add save to use it; taper off save to switch it off
    const words = rest.filter((w) => w !== 'save');
    const saving = rest.includes('save');
    const { settings } = await pricingClient.loadSettings();
    const said = (s) => (s.taperKm === null ? 'off' : `past ${s.taperKm} km, each further km at ${s.taperPercent}% of its price${s.taperEndKm !== null ? `, up to ${s.taperEndKm} km (full price for each km after)` : ''}`);
    if (words.length === 0) { console.log(`Long-trip taper: ${said(settings)}. Try: npm run pricing taper 30 40`); return; }
    const change = words[0] === 'off'
      ? { taperKm: null }
      : {
        taperKm: number(words[0], 'the km the taper starts from'),
        taperPercent: words[1] === undefined ? settings.taperPercent : number(words[1], 'the share of each further km, in %'),
        // npm run pricing taper 18 20 40: the taper ends at 40 km; "taper 18 20" alone runs on to every length.
        taperEndKm: words[2] === undefined || words[2] === 'none' ? null : number(words[2], 'the km the taper ends at'),
      };
    if (change.taperKm !== null && change.taperEndKm !== null && !(change.taperEndKm > change.taperKm && change.taperEndKm <= 200)) throw new Error(`The end must be past the start, at most 200 km: npm run pricing taper ${change.taperKm} ${change.taperPercent} ${change.taperKm + 20}`);
    if (change.taperKm !== null && !(change.taperKm >= 5 && change.taperKm <= 100)) throw new Error('Say the km between 5 and 100: npm run pricing taper 30 40');
    if (change.taperKm !== null && !(change.taperPercent >= 0 && change.taperPercent <= 100)) throw new Error('Say the share in %, 0 to 100: npm run pricing taper 30 40');
    const now = config.normalizePricingSettings({ ...settings, taperKm: null });
    const tapered = config.normalizePricingSettings({ ...settings, ...change });
    const noCap = config.normalizePricingSettings({ ...settings, ...change, outerCapNgn: null });
    if (change.taperKm !== null) {
      // Real trips: every quote of the last 14 days at or past the start, one per trip, priced again at its own hour.
      const since = new Date(Date.now() - 14 * 864e5);
      const rows = await prisma.pricingQuote.findMany({ where: { createdAt: { gte: since }, distanceKm: { gte: Math.max(0, change.taperKm - 5) } }, orderBy: { createdAt: 'desc' } });
      const seen = new Set();
      const trips = rows.filter((q) => { const k = q.tripKey || q.id; if (seen.has(k)) return false; seen.add(k); return true; });
      const priced = (s, q) => {
        config.setPricingSettings(s);
        return config.calculateSuggestedFare(q.distanceKm, { durationSeconds: q.durationSeconds, trafficRatio: q.trafficRatio ?? 1, demandFactor: q.demandFactor, origin: { lat: q.originLat, lng: q.originLng }, destination: { lat: q.destLat, lng: q.destLng }, at: q.createdAt }).suggestedFareNgn;
      };
      const all = trips.map((q) => ({ km: q.distanceKm, outer: config.underOuterCap(settings, { lat: q.originLat, lng: q.originLng }, { lat: q.destLat, lng: q.destLng }), other: q.marketFareNgn == null ? null : Number(q.marketFareNgn), now: priced(now, q), taper: priced(tapered, q), noCap: priced(noCap, q) }));
      const pct = (a, b) => (b ? `${a >= b ? '+' : ''}${Math.round((a / b - 1) * 100)}%` : '—');
      const avg = (xs, f) => (xs.length ? Math.round(xs.reduce((t, x) => t + f(x), 0) / xs.length / 50) * 50 : null);
      const bands = [[change.taperKm - 5, change.taperKm], [change.taperKm, change.taperKm + 10], [change.taperKm + 10, change.taperKm + 20], [change.taperKm + 20, 1000]];
      console.log(`Long-trip taper ${said(tapered)}: real trips of the last 14 days (${all.length}), each priced again at its own hour. Averages:`);
      console.table(bands.flatMap(([a, b]) => [true, false].map((outer) => {
        const xs = all.filter((t) => t.km >= a && t.km < b && t.outer === outer && t.other);
        if (!xs.length) return null;
        return { km: b >= 1000 ? `${a}+` : `${a}–${b}`, where: outer ? 'outer' : 'other', trips: xs.length, otherApp: naira(avg(xs, (t) => t.other)), now: naira(avg(xs, (t) => t.now)), taper: naira(avg(xs, (t) => t.taper)), taperNoCap: naira(avg(xs, (t) => t.noCap)), noCapVsOther: pct(avg(xs, (t) => t.noCap), avg(xs, (t) => t.other)) };
      }).filter(Boolean)));
      // The trips themselves, longest first: what each rider would have seen.
      console.log('The 12 longest:');
      console.table([...all].sort((x, y) => y.km - x.km).slice(0, 12).map((t) => ({ km: Number(t.km.toFixed(1)), where: t.outer ? 'outer' : 'other', otherApp: naira(t.other), now: naira(t.now), taperNoCap: naira(t.noCap) })));
      // A longer trip never shows less than a shorter one: walk 1 km steps on a clear road from one outer area.
      const ikorodu = config.PRICING_AREAS.find((a) => a.key === 'ikorodu');
      let drop = null;
      config.setPricingSettings(noCap);
      let last = 0;
      for (let km = change.taperKm - 3; km <= Math.max(change.taperKm + 40, (change.taperEndKm ?? 0) + 40, 100); km += 0.5) {
        const p = config.calculateSuggestedFare(km, { durationSeconds: Math.round(km * 2.5 + 4) * 60, trafficRatio: 1, origin: { lat: ikorodu.center[0], lng: ikorodu.center[1] } }).suggestedFareNgn;
        if (p + 50 < last && !drop) drop = { km, p, last };
        last = Math.max(last, p);
      }
      console.log(drop ? `Note: ${drop.km} km shows ${naira(drop.p)}, under a shorter trip's ${naira(drop.last)}.` : 'A longer trip never shows less than a shorter one (cap off, from Ikorodu, every 500 m).');
      config.setPricingSettings(settings);
    }
    if (!saving) { console.log(`Nothing saved. To use it: npm run pricing taper ${change.taperKm === null ? 'off' : `${change.taperKm} ${change.taperPercent}${change.taperEndKm !== null ? ` ${change.taperEndKm}` : ''}`} save${change.taperKm === null ? '' : '  (the outer cap stays as it is: npm run pricing outer cap off to drop it)'}`); return; }
    return save(() => change, (s) => (s.taperKm === null ? 'No long-trip taper: long trips are priced as before.' : `Long trips now taper: ${said(s)}. The lowest offer and the top bid sit around the new price.`));
  },
  minimum: async () => {
    const [word, value] = rest;
    if (word !== 'share') throw new Error('npm run pricing minimum share 0.85 | minimum share off');
    const share = value === 'off' ? null : number(value, 'the share (0.85 = 85% of the suggested price)');
    if (share !== null && !(share >= 0.5 && share <= 1)) throw new Error('Say the share between 0.5 and 1 (0.85 = 85% of the suggested price): npm run pricing minimum share 0.85');
    return save(() => ({ minOfferShare: share }), (s) => (s.minOfferShare === null
      ? `The lowest offer is back to the suggested price less ${naira(s.minOfferGapNgn)}.`
      : `The lowest offer is now ${Math.round(s.minOfferShare * 100)}% of the suggested price: ₦10,000 suggested, ${naira(Math.ceil(10000 * s.minOfferShare / 50) * 50)} lowest.`));
  },
};

const run = commands[command];
if (!run) {
  console.log('Use: npm run pricing [status | floor|traffic|demand on|off | areas | area KEY PICKUP [DROPOFF] | area-fit [save] | model-on | model-off | quotes | try KM MINUTES [AREA] | discount N | closest N | premium N | ceiling N|off | extra N | margin PERCENT | lift N | curve [fit [save] | on | off] | holiday [list | add DATE | remove DATE | restore DATE] | rain [on | off | now] | surge [on | off | max N | min N] | simulate [KM MINUTES] | period morning|afternoon|evening|night N|MIN-MAX|off | report [DAYS] | raise PERCENT | short PERCENT [KM] [END_KM] [save] | long PERCENT [KM] [START_KM] [save] | taper KM PERCENT [END_KM] [save] | taper off save | cut PERCENT [KM] [START_KM] [save] | cut far PERCENT [KM] [START_KM] [save] | drop PERCENT [KM] [START_KM] [save] | bid cap PERCENT|off [save] | trials SHARE | sample KM MINUTES PRICE [rush|quiet] [AREA] [at=YYYY-MM-DDTHH:MM] | samples | fit [save] | indrive quiet|rush BASE KM MINUTE | indrive band BELOW ABOVE [save] | indrive band figures BASE KM MINUTE [save] | indrive band off | linc [on | off | above N | sample KM MIN PRICE [at=…] | fit [save]]]');
} else {
  await run().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
await prisma.$disconnect();
