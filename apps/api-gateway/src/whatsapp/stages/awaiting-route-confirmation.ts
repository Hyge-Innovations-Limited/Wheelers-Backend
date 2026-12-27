import { clearBookingStage, clearPendingRoute, getPendingRoute, setActiveRide, setBookingStage, storeLastRoute, storePendingRoute, storeWhatsappRide } from '../../whatsapp-flows/bid-state';
import { isCancelCommand, isEditDestinationCommand, isEditPickupCommand, parseCounterOffer } from '../../whatsapp/parse';
import { appendWhatsappConversation } from '../../LLM/conversation-store';
import { replyAndLog, sendMetaReply } from '../../whatsapp/send';
import { answerMidBooking } from '../mid-booking-answer';
import { geocodeAddress } from '../../LLM/geocoding';
import { TIMED_OUT_REPLY, planRouteSafe } from '../../whatsapp/trip';
import { randomUUID } from 'crypto';
import { RideRequestedEvent } from '@wheleers/kafka-schemas';
import type { StageContext } from '../stage-context';
import { clearSaidTripDetails, searchTripDetails } from '../trip-details-said';

/** The awaitingRouteConfirmation stage of the chat, carved out of handleIncomingMetaMessage. Returns true when it answered the message. */
export async function awaitingRouteConfirmation(ctx: StageContext): Promise<boolean> {
  const { deps, incomingMessage, phone, user } = ctx;

    const pendingRoute = await getPendingRoute(deps.redisClient, user.id);
    const answer = incomingMessage.trim();

    if (isCancelCommand(answer)) {
      await clearPendingRoute(deps.redisClient, user.id);
      await clearBookingStage(deps.redisClient, user.id);
      const reply = 'Okay, nothing booked. Message me whenever you need a ride.';
      await appendWhatsappConversation(deps.redisClient, phone, [
        { role: 'user', content: incomingMessage },
        { role: 'assistant', content: reply },
      ]);
      await sendMetaReply(deps, phone, reply);
      return true;
    }

    if (!pendingRoute || pendingRoute.offerNgn === undefined) {
      await clearBookingStage(deps.redisClient, user.id);
      const reply = TIMED_OUT_REPLY;
      await appendWhatsappConversation(deps.redisClient, phone, [
        { role: 'user', content: incomingMessage },
        { role: 'assistant', content: reply },
      ]);
      await sendMetaReply(deps, phone, reply);
      return true;
    }

    const confirmed = /^(?:y|ya|yes|yeah|yep|ok|okay|correct|right|sure|go|confirm(?:ed)?|book(?:\s+it)?)(?:\s+(?:please|book(?:\s+it)?|go|proceed|confirm|now|abeg))?[\s!.]*$/i.test(answer);

    if (!confirmed) {
      // A new price is the correction we invited — apply it and re-confirm.
      const newOffer = parseCounterOffer(answer);
      if (newOffer !== null) {
        if (newOffer < pendingRoute.minOfferNgn) {
          const reply = `₦${newOffer.toLocaleString()} is below the lowest price for this trip, *₦${pendingRoute.minOfferNgn.toLocaleString()}*.\n\nSend a higher price, or reply *yes* to keep ₦${pendingRoute.offerNgn.toLocaleString()}.`;
          await appendWhatsappConversation(deps.redisClient, phone, [
            { role: 'user', content: incomingMessage },
            { role: 'assistant', content: reply },
          ]);
          await sendMetaReply(deps, phone, reply);
          return true;
        }
        await storePendingRoute(deps.redisClient, user.id, { ...pendingRoute, offerNgn: newOffer });
        await setBookingStage(deps.redisClient, user.id, 'awaiting_route_confirmation');
        const reply = [
          `Price updated to *₦${newOffer.toLocaleString()}*`,
          ``,
          `Pickup: *${pendingRoute.pickupAddress}*`,
          ``,
          `Destination: *${pendingRoute.destAddress}*`,
          ``,
          `Reply *yes* to find drivers, or *edit pickup <address>* / *edit destination <address>* to change a place.`,
        ].join('\n');
        await appendWhatsappConversation(deps.redisClient, phone, [
          { role: 'user', content: incomingMessage },
          { role: 'assistant', content: reply },
        ]);
        await sendMetaReply(deps, phone, reply);
        return true;
      }

      // A question about the ride ("is it private?", "what time?") gets a
      // real answer instead of being geocoded as a place.
      // Only questions today's patterns know: anything else here is an address correction.
      const answerQuestion = await answerMidBooking(deps, {
        phone,
        message: answer,
        trip: {
          pickupAddress: pendingRoute.pickupAddress,
          destAddress: pendingRoute.destAddress,
          stops: pendingRoute.stops,
          durationSeconds: pendingRoute.durationSeconds,
          distanceKm: pendingRoute.distanceKm,
          suggestedFareNgn: pendingRoute.suggestedFareNgn,
          minOfferNgn: pendingRoute.minOfferNgn,
          offerNgn: pendingRoute.offerNgn,
        },
        step: 'route',
        onlyKnownQuestions: true,
      });
      if (answerQuestion) {
        await replyAndLog(deps, phone, incomingMessage,
          `${answerQuestion}\n\nReply *yes* to find a driver, or send a corrected price or address.`);
        return true;
      }

      // Anything else is an address correction. The price handler knows
      // "edit pickup <address>" / "edit destination <address>"; a bare
      // address is applied as the destination directly.
      await setBookingStage(deps.redisClient, user.id, 'awaiting_price');
      if (!isEditPickupCommand(answer) && !isEditDestinationCommand(answer) && answer.length >= 3) {
        const geo = await geocodeAddress(deps.googleMapsApiKey, answer);
        if (geo) {
          const pickup = { lat: pendingRoute.pickupLat, lng: pendingRoute.pickupLng, address: pendingRoute.pickupAddress };
          const destination = { lat: geo.lat, lng: geo.lng, address: geo.formattedAddress };
          const replanned = await planRouteSafe(deps, pickup, destination);
          if (replanned) {
            await storePendingRoute(deps.redisClient, user.id, {
              pickupLat: pickup.lat,
              pickupLng: pickup.lng,
              pickupAddress: pickup.address,
              destLat: destination.lat,
              destLng: destination.lng,
              destAddress: destination.address,
              distanceKm: replanned.distanceKm,
              durationSeconds: replanned.durationSeconds,
              suggestedFareNgn: replanned.suggestedFareNgn,
              minOfferNgn: replanned.minOfferNgn,
              ratePerKmNgn: replanned.ratePerKmNgn,
              route: replanned.geometry,
            });
            const reply = [
              `Destination updated`,
              ``,
              `Pickup: *${pickup.address}*`,
              `Destination: *${destination.address}*`,
              `${replanned.distanceKm.toFixed(1)} km · ~${Math.ceil(replanned.durationSeconds / 60)} min`,
              `Minimum fare: ₦${replanned.minOfferNgn.toLocaleString()}`,
              `Suggested fare: ₦${replanned.suggestedFareNgn.toLocaleString()}`,
              ``,
              `Send your offer, or *edit pickup <address>* if the pickup is wrong.`,
            ].join('\n');
            await appendWhatsappConversation(deps.redisClient, phone, [
              { role: 'user', content: incomingMessage },
              { role: 'assistant', content: reply },
            ]);
            await sendMetaReply(deps, phone, reply);
            return true;
          }
        }
      }
      const reply = [
        `Got it. Nothing booked yet.`,
        ``,
        `Send your *price* to start the search, or *edit pickup <address>* / *edit destination <address>* to change a place.`,
      ].join('\n');
      await appendWhatsappConversation(deps.redisClient, phone, [
        { role: 'user', content: incomingMessage },
        { role: 'assistant', content: reply },
      ]);
      await sendMetaReply(deps, phone, reply);
      return true;
    }

    const pickup = {
      lat: pendingRoute.pickupLat,
      lng: pendingRoute.pickupLng,
      address: pendingRoute.pickupAddress,
    };
    const destination = {
      lat: pendingRoute.destLat,
      lng: pendingRoute.destLng,
      address: pendingRoute.destAddress,
    };
    const offerNgn = pendingRoute.offerNgn;

    // Two quick "yes"es (different wamids) must not book twice.
    const publishClaim = await deps.redisClient.setIfNotExists(`whatsapp:user:${user.id}:publishing`, '1', 30).catch(() => true);
    if (!publishClaim) return true;

    const rideId = randomUUID();
    const event = RideRequestedEvent.parse({
      eventType: 'RIDE_REQUESTED',
      channel: 'WHATSAPP',
      rideId,
      riderId: user.id,
      pickup,
      destination,
      stops: pendingRoute.stops ?? [],
      plannedDistanceKm: pendingRoute.distanceKm,
      plannedDurationSeconds: pendingRoute.durationSeconds,
      fareEstimateNgn: pendingRoute.suggestedFareNgn,
      paymentMethod: 'WALLET',
      riderOfferNgn: offerNgn,
      suggestedFareNgn: pendingRoute.suggestedFareNgn,
      minOfferNgn: pendingRoute.minOfferNgn,
      ratePerKmNgn: pendingRoute.ratePerKmNgn,
      route: pendingRoute.route,
      ...(await searchTripDetails(deps.redisClient, user.id, undefined, pendingRoute.tripDetails)),
      timestamp: new Date().toISOString(),
    });

    try {
      await deps.publisher.publishRideEvent(event);
    } catch (publishError) {
      console.error('[api-gateway][whatsapp] ride publish FAILED — quote kept', {
        rideId,
        riderId: user.id,
        error: publishError instanceof Error ? publishError.message : String(publishError),
      });
      await deps.redisClient.del(`whatsapp:user:${user.id}:publishing`).catch(() => {});
      const reply = "I couldn't start the search just now. Reply *yes* to try again.";
      await appendWhatsappConversation(deps.redisClient, phone, [
        { role: 'user', content: incomingMessage },
        { role: 'assistant', content: reply },
      ]);
      await sendMetaReply(deps, phone, reply);
      return true;
    }
    await clearPendingRoute(deps.redisClient, user.id);

    await storeWhatsappRide(deps.redisClient, rideId, {
      riderId: user.id,
      phone,
      pickupAddress: pickup.address,
      pickupLat: pickup.lat,
      pickupLng: pickup.lng,
      destinationAddress: destination.address,
      destinationLat: destination.lat,
      destinationLng: destination.lng,
      distanceKm: pendingRoute.distanceKm,
      durationSeconds: pendingRoute.durationSeconds,
      offerNgn,
      suggestedFareNgn: pendingRoute.suggestedFareNgn,
      paymentMethod: 'WALLET',
      createdAt: new Date().toISOString(),
    });
    await setActiveRide(deps.redisClient, user.id, rideId);
    await setBookingStage(deps.redisClient, user.id, 'searching');
    await storeLastRoute(deps.redisClient, user.id, {
      pickupLat: pendingRoute.pickupLat,
      pickupLng: pendingRoute.pickupLng,
      pickupAddress: pendingRoute.pickupAddress,
      destLat: pendingRoute.destLat,
      destLng: pendingRoute.destLng,
      destAddress: pendingRoute.destAddress,
      distanceKm: pendingRoute.distanceKm,
      durationSeconds: pendingRoute.durationSeconds,
      suggestedFareNgn: pendingRoute.suggestedFareNgn,
      minOfferNgn: pendingRoute.minOfferNgn,
      ratePerKmNgn: pendingRoute.ratePerKmNgn,
      route: pendingRoute.route,
      offerNgn,
      ...(event.tripDetails ? { tripDetails: event.tripDetails } : {}),
    });
    await clearSaidTripDetails(deps.redisClient, user.id);

    const reply = [
      `*Finding you a driver*`,
      ``,
      `Pickup: *${pickup.address}*`,
      ``,
      `Destination: *${destination.address}*`,
      ``,
      `Your price: *₦${offerNgn.toLocaleString()}*`,
      ``,
      `Drivers near you can see it now. Their offers come in here.`,
    ].join('\n');

    await appendWhatsappConversation(deps.redisClient, phone, [
      { role: 'user', content: incomingMessage },
      { role: 'assistant', content: reply },
    ]);
    await sendMetaReply(deps, phone, reply);
    return true;
    return false;
}
