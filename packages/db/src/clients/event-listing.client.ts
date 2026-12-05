import type { EventListing } from '@prisma/client';
import { prisma } from '../prisma';

/**
 * Events for the website's /event page (Timi, 5 Dec 2026). The events worker writes what it reads on the ticket
 * sites; a person says yes or no to each new one; the page reads what is LIVE.
 */
export type EventStatus = 'FOUND' | 'LIVE' | 'SKIPPED' | 'GONE';

/** What a ticket site says about one event. */
export interface EventFacts {
  source: string;
  sourceId: string;
  kind: 'party' | 'conference';
  name: string;
  startsAt: Date;
  venue: string;
  area: string;
  lat: number | null;
  lng: number | null;
  priceNgn: number | null;
  soldOut: boolean;
  imageUrl: string | null;
  ticketUrl: string;
}

const facts = (e: EventFacts) => ({
  name: e.name, startsAt: e.startsAt, venue: e.venue, area: e.area, lat: e.lat, lng: e.lng,
  priceNgn: e.priceNgn, soldOut: e.soldOut, imageUrl: e.imageUrl, ticketUrl: e.ticketUrl,
});

export const eventListingClient = {
  /** Every event known from one ticket site. */
  ofSource(source: string): Promise<EventListing[]> {
    return prisma.eventListing.findMany({ where: { source } });
  },

  /** A new find: LIVE when it is one a person already put on the page, FOUND (waiting for a yes) otherwise. */
  add(e: EventFacts, live: boolean, now: Date): Promise<EventListing> {
    return prisma.eventListing.create({
      data: { source: e.source, sourceId: e.sourceId, kind: e.kind, ...facts(e), status: live ? 'LIVE' : 'FOUND', seenAt: now, ...(live ? { decidedAt: now, decidedBy: 'listed by hand' } : {}) },
    });
  },

  /** Seen again: what the site says now. One taken down that is back returns to what a person had decided. */
  seen(row: EventListing, e: EventFacts, now: Date): Promise<EventListing> {
    const back = row.status === 'GONE' ? { status: row.decidedBy ? 'LIVE' : 'FOUND' } : {};
    return prisma.eventListing.update({ where: { id: row.id }, data: { ...facts(e), seenAt: now, ...back } });
  },

  markGone(id: string): Promise<EventListing> {
    return prisma.eventListing.update({ where: { id }, data: { status: 'GONE' } });
  },

  /** New finds nobody has been asked about yet, the soonest first. */
  waitingToAsk(now: Date, limit: number): Promise<EventListing[]> {
    return prisma.eventListing.findMany({ where: { status: 'FOUND', askedAt: null, startsAt: { gt: now } }, orderBy: { startsAt: 'asc' }, take: limit });
  },

  async markAsked(id: string, now: Date): Promise<void> {
    await prisma.eventListing.update({ where: { id }, data: { askedAt: now } });
  },

  /**
   * A person's yes or no. Only the first answer counts: `changed` is false when it was already answered (or taken
   * down), and the row comes back as it stands.
   */
  async decide(id: string, yes: boolean, by: string, now: Date): Promise<{ row: EventListing; changed: boolean } | null> {
    const done = await prisma.eventListing.updateMany({
      where: { id, status: 'FOUND' },
      data: { status: yes ? 'LIVE' : 'SKIPPED', decidedAt: now, decidedBy: by.slice(0, 80) },
    });
    const row = await prisma.eventListing.findUnique({ where: { id } });
    return row ? { row, changed: done.count === 1 } : null;
  },

  /**
   * What the page needs: the LIVE events not yet over (an event stays until 6 the next morning in Lagos, so a day is
   * kept in hand), and the ticket links of those a person refused or that were taken down.
   */
  async page(now: Date): Promise<{ live: EventListing[]; off: string[] }> {
    const since = new Date(now.getTime() - 36 * 3600_000);
    const rows = await prisma.eventListing.findMany({ where: { status: { in: ['LIVE', 'SKIPPED', 'GONE'] }, startsAt: { gt: since } }, orderBy: { startsAt: 'asc' } });
    return { live: rows.filter((r) => r.status === 'LIVE'), off: rows.filter((r) => r.status !== 'LIVE').map((r) => r.ticketUrl) };
  },
};
