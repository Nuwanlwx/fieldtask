import Dexie, { type DBCore, type Middleware, type Table, type Transaction } from 'dexie';
import type { CachedTask, MetaEntry, OutboxOp } from './offline-db.models';

export interface OfflineDbVersion {
  version: number;
  stores: Record<string, string | null>;
  upgrade?: (tx: Transaction) => void | PromiseLike<unknown>;
}

/**
 * Append-only list of schema versions, applied in a loop. Never edit a shipped entry:
 * add a new one (with an optional upgrade function) instead.
 */
export const OFFLINE_DB_VERSIONS: readonly OfflineDbVersion[] = [
  {
    version: 1,
    stores: {
      // key = entityKey, e.g. 'server:12'
      tasks: 'key, assignedToMe',
      // seq = creation order
      outbox: '++seq, &opId, entityKey, dependsOn',
      // { key: 'owner', value: userId }, { key: 'assignedRefreshedAt', ... }
      meta: 'key',
    },
  },
];

export const OWNER_META_KEY = 'owner';

export function offlineDbName(userId: number): string {
  return `fieldtask-${userId}`;
}

/** The database already belongs to another user: it was opened under the wrong name. */
export class OfflineDbOwnerMismatchError extends Error {
  constructor() {
    super('Offline database belongs to another user');
    this.name = 'OfflineDbOwnerMismatchError';
  }
}

/** Gives repositories the currently open per-user database (it changes with the session). */
export interface OfflineDbSource {
  current(): FieldTaskOfflineDb;
}

export function isQuotaExceeded(error: unknown): boolean {
  let current = error as { name?: string; inner?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; current && depth < 4; depth++) {
    if (current.name === 'QuotaExceededError') return true;
    current = (current.inner ?? current.cause) as typeof current;
  }
  return false;
}

/**
 * Dexie only offers `chromeTransactionDurability` for the whole database, not per transaction.
 * This DBCore middleware gives the same effect per transaction: every readwrite transaction that
 * includes the outbox store asks for `durability: 'strict'` ("saved offline" means on disk, human
 * decision after B4), while cache-only transactions keep the browser default.
 */
export const strictOutboxDurability: Middleware<DBCore> = {
  stack: 'dbcore',
  name: 'strictOutboxDurability',
  create: (down) => ({
    ...down,
    transaction: (stores, mode, options) =>
      down.transaction(
        stores,
        mode,
        mode === 'readwrite' && stores.includes('outbox')
          ? { ...options, durability: 'strict' }
          : options,
      ),
  }),
};

export class FieldTaskOfflineDb extends Dexie {
  declare tasks: Table<CachedTask, string>;
  declare outbox: Table<OutboxOp, number>;
  declare meta: Table<MetaEntry, string>;

  constructor(
    readonly userId: number,
    versions: readonly OfflineDbVersion[] = OFFLINE_DB_VERSIONS,
  ) {
    super(offlineDbName(userId));
    for (const v of versions) {
      const version = this.version(v.version).stores(v.stores);
      if (v.upgrade) version.upgrade(v.upgrade);
    }
    // Another tab's upgrade or a logout deletion must never be blocked by this connection.
    this.on('versionchange', () => {
      this.close();
    });
    this.use(strictOutboxDurability);
  }

  /** Opens the database and enforces the owner check (defence in depth for US-6.3). */
  async openForOwner(): Promise<void> {
    await this.open();
    try {
      const owner = await this.transaction('rw', this.meta, async () => {
        const entry = await this.meta.get(OWNER_META_KEY);
        if (!entry) {
          await this.meta.put({ key: OWNER_META_KEY, value: this.userId });
          return this.userId;
        }
        return entry.value;
      });
      if (owner !== this.userId) throw new OfflineDbOwnerMismatchError();
    } catch (error) {
      this.close();
      throw error;
    }
  }
}
