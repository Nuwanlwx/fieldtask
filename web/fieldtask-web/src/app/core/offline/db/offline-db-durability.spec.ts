import Dexie from 'dexie';
import type { MockInstance } from 'vitest';
import { DexieOfflineCache } from '../offline-cache';
import { DexieOutbox } from '../outbox';
import { makeOp, makeTask, newUserId } from '../testing/offline-fixtures';
import { FieldTaskOfflineDb } from './offline-db';

// Human decision after B4: outbox writes are durable on disk before "saved offline" is shown;
// cache writes keep the browser default.
describe('transaction durability', () => {
  let db: FieldTaskOfflineDb;
  let outbox: DexieOutbox;
  let cache: DexieOfflineCache;
  let spy: MockInstance<IDBDatabase['transaction']>;

  interface Call {
    stores: string[];
    mode: string | undefined;
    durability: string | undefined;
  }
  const calls = (): Call[] =>
    spy.mock.calls.map(([stores, mode, options]) => ({
      stores: typeof stores === 'string' ? [stores] : [...stores],
      mode,
      durability: options?.durability,
    }));

  beforeEach(async () => {
    // Dexie binds IDBDatabase.transaction when the database opens, so spy before opening.
    spy = vi.spyOn(IDBDatabase.prototype, 'transaction');
    db = new FieldTaskOfflineDb(newUserId());
    await db.openForOwner();
    spy.mockClear();
    const source = { current: () => db };
    outbox = new DexieOutbox(source);
    cache = new DexieOfflineCache(source, { show: () => undefined }, { now: () => 1 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    db.close();
    await Dexie.delete(db.name);
  });

  it('add, update, remove and remapEntity request strict durability', async () => {
    const added = await outbox.add(makeOp('op-1', 'temp:t1'));
    await outbox.update({ ...added, attempts: 1 });
    await outbox.remapEntity({
      from: { kind: 'temp', id: 't1' },
      to: { kind: 'server', id: 5 },
    });
    await outbox.remove(['op-1']);

    const writes = calls().filter((c) => c.mode === 'readwrite');
    expect(writes).toHaveLength(4);
    expect(writes.every((c) => c.stores.includes('outbox') && c.durability === 'strict')).toBe(
      true,
    );
  });

  it('reads and cache-only writes do not ask for strict durability', async () => {
    await outbox.all();
    await cache.setMeta('k', 1);
    await cache.replaceAssigned([makeTask(1)], new Set());

    expect(calls().length).toBeGreaterThan(0);
    expect(calls().some((c) => c.durability === 'strict')).toBe(false);
  });

  it('the quota-eviction transaction is strict too', async () => {
    vi.spyOn(db.outbox, 'add').mockRejectedValueOnce(
      new DOMException('quota', 'QuotaExceededError'),
    );
    await outbox.add(makeOp('op-1', 'server:1'));

    const strict = calls().filter((c) => c.mode === 'readwrite' && c.stores.includes('tasks'));
    expect(strict.length).toBeGreaterThan(0);
    expect(strict.every((c) => c.durability === 'strict')).toBe(true);
  });
});
