import { PrismaClient } from '@prisma/client';

// Prisma recommends a singleton pattern to avoid exhausting the connection pool
// during hot-reload in development. In production there's only one instance
// so this just returns the same client every time.
const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

function shouldLogPrismaQueries(): boolean {
  return process.env['PRISMA_LOG_QUERIES'] === 'true';
}

/**
 * How long a database connection is kept before Prisma replaces it, in seconds. Prisma's own default is 300.
 *
 * Why an hour (Timi, 6 Dec 2026: make it faster). Watched on the laptop, connection by connection: Prisma throws a
 * connection away 300 seconds after it was OPENED, used or not, and the next read opens a new one. A new connection
 * has run nothing yet, so every read's first run on it is slow (the database has to load what it knows about the
 * table and plan the query again): 60 to 90 ms a read in a burst, against 8 ms on one that has run it before. So
 * every five minutes every screen was "the first time" again, and a rarely opened screen always was: the Health
 * page showed bids, earnings and ride history at about 70 ms a read where Postgres itself took 1 ms.
 *
 * The number of connections does not change: a connection past its time was already kept open until something
 * asked for it, and then replaced one for one.
 *
 * What it costs, tried on the laptop by dropping a pool's own connections as a database restart does: with either
 * setting a dropped connection fails the one read that finds it, is thrown away, and the next read is fine. With
 * five minutes, a dropped connection older than that was replaced before use and failed nothing; with the hour it
 * fails that one read. So after the database alone restarts (the services still up), a few more single reads
 * fail, once each, at most one per open connection. A deploy or a server reboot starts the services, and their
 * pools, afresh.
 */
export const CONNECTION_LIFETIME_SECONDS = 60 * 60;

/**
 * DATABASE_URL with the pool's settings added. Whatever the URL already sets itself is left as it is, except the pool's
 * size for a process given its own (DB_POOL_SIZE, set in ecosystem.config.cjs: places-service reads its table once an
 * hour and needs 2, not the 10 every other service gets).
 */
export function buildDatasourceUrl(base: string | undefined = process.env['DATABASE_URL']): string | undefined {
  if (!base) return undefined;
  const ownPool = Number.parseInt(process.env['DB_POOL_SIZE'] ?? '', 10);
  if (Number.isFinite(ownPool) && ownPool > 0) {
    base = /[?&]connection_limit=\d+/.test(base)
      ? base.replace(/([?&])connection_limit=\d+/, `$1connection_limit=${ownPool}`)
      : `${base}${base.includes('?') ? '&' : '?'}connection_limit=${ownPool}`;
  }
  const add: string[] = [];
  if (!base.includes('connection_limit')) add.push('connection_limit=20', 'pool_timeout=30');
  if (!base.includes('max_idle_connection_lifetime')) add.push(`max_idle_connection_lifetime=${CONNECTION_LIFETIME_SECONDS}`);
  if (add.length === 0) return base;
  return `${base}${base.includes('?') ? '&' : '?'}${add.join('&')}`;
}

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    // Queries are always emitted as events: how long Postgres itself took for
    // each, so the Health page can tell a slow query from one waiting for a
    // free connection (query-timing.ts). Printed too with PRISMA_LOG_QUERIES.
    log: [
      { emit: 'event', level: 'query' },
      ...(shouldLogPrismaQueries() ? [{ emit: 'stdout' as const, level: 'query' as const }] : []),
      { emit: 'stdout', level: 'warn' },
      { emit: 'stdout', level: 'error' },
    ],
    datasourceUrl: buildDatasourceUrl(),
  });

if (process.env['NODE_ENV'] !== 'production') {
  globalForPrisma.prisma = prisma;
}
