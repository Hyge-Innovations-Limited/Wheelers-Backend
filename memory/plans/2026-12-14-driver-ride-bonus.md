# Driver pay: 5% commission, no VAT, no WhatsApp fee, ₦300 Ride bonus (Timi, 14 Dec 2026)

Status: PLAN ONLY, no code. Waiting for Timi to say go.

## What Timi asked
- Commission 5% (now 3.5%).
- VAT 7.5% shown struck through, "Not charged". The driver keeps it.
- No WhatsApp fee. We stop collecting the ₦300 and drivers no longer see that line.
- The ₦300 is called "Booking fee": Wheelers collects it from the rider and gives it to the driver as a "Ride bonus".
- The rider's price does not change.

## The money (rider pays ₦3,300)
| Line | Today (v5) | New (v6) |
|---|---|---|
| Booking fee / WhatsApp fee | −₦300 | −₦300, then back as Ride bonus +₦300 |
| VAT 7.5% | −₦225 | ~~₦225~~ Not charged |
| State levy | −₦30 | −₦30 |
| Commission | 3.5% −₦105 | 5% −₦150 |
| **Driver gets** | **₦2,640** | **₦3,120 (+₦480)** |
| Wheelers keeps | ₦630 (incl. VAT) | ₦150 |

The formula: driver = fare − 5% × (fare − ₦300) − ₦30.
- ₦2,600 trip: ₦2,017 → ₦2,455 (+₦438)
- ₦8,450 trip: ₦7,224 → ₦8,013 (+₦789)

Cash trip of ₦3,300: the driver owes ₦180 (commission and levy), not ₦660. The ₦1,000 cap is now reached after about 5 cash trips, not about 1.5.

## Steps (one builder each, in order)
1. **backend**: pricing version 6 in packages/config/src/pricing.ts (calculateRideFees, with the same rule in the app's lib/ride-fees.ts):
   - The ₦300 becomes bookingFeeNgn and rideBonusNgn, with whatsappFeeNgn = 0 and vatNgn = 0.
   - Commission is 5% of (fare − ₦300); the levy stays ₦30.
   - Behind a switch, DRIVER_RIDE_BONUS=on. Off means v5 as today.
   - Every ride keeps the version stamped on it when it was booked (kafka/consumer.ts:1121, rider.client.ts:354), so rides already under way finish under v5.
   - Calls with no version (wallet-service ride-events.consumer.ts:52/123/156, whatsapp-notifier.ts:584/768) must pass the ride's version, or they would split a v5 ride the v6 way.
   - wallet.client.ts records rideBonusNgn and writes whatsappFeeNgn/vatNgn as 0.
   - Cash owed is commission + levy. Referral fee credit pays the same.
2. **driver-app**: lib/ride-fees.ts v6, used by app/driver/payout.tsx:
   - The lines read (Timi, 15 Dec): Trip fare, Commission · 5%, VAT · 7.5% with the whole line struck through (not counted), State levy, Ride bonus +₦300 (green), You earned. There is no Booking fee line. A cash trip adds "Cash from rider ₦3,300" and "You owe Wheelers".
   - Also update the bid and request screens' take-home (PerKmChip, lib/cash.ts), earnings and wallet history labels.
   - Old apps map v6 to v5 (pricingVersionOf caps at 5) and would show ₦2,640 instead of ₦3,120. That is why the OTA goes before the switch.
3. **backend**: admin and Studio reports (studio-dataset.ts, workbook.ts, admin-analytics.client.ts) get a Ride bonus column, with VAT and WhatsApp fee at 0 on v6 rides.
4. **docs**: update the Driver Guide (no WhatsApp fee, ₦300 Ride bonus) after the switch is on.
5. **ux**, then **adversary** and **regression**:
   - The rider's fare stays the same for 10 real quotes.
   - A v5 ride that ends after the switch keeps v5.
   - Cash owed, the ₦1,000 cap and the fee credit all work.

Deploy order: server (switch off) → OTA → switch on.

## Open for Timi
1. The ₦30 Lagos levy: still taken? (The plan says yes.)
2. DECIDED 15 Dec: start at Trip fare, no Booking fee line, the whole VAT line struck through.
3. Do old v5 rides in wallet history keep their old lines (WhatsApp fee, VAT)? (The plan says yes, history stays true.)
4. DECIDED 15 Dec: VAT line struck through only, no "Not collected" text (Timi).
5. DECIDED 15 Dec: the cash cap stays ₦1,000 (Timi left it to me; no change asked).
Timi: "The UI is good" (15 Dec). Still waiting for go.
