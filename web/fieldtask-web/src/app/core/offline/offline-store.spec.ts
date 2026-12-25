import Dexie from 'dexie';
import { firstValueFrom, type Observable } from 'rxjs';
import { filter } from 'rxjs/operators';
import type { Clock } from '../clock';
import { FieldTaskOfflineDb } from './db/offline-db';
import { entityKey } from './db/offline-db.models';
import { InMemoryOfflineCache, InMemoryOutbox } from './in-memory-offline-store';
import { DexieOfflineCache, type OfflineCache } from './offline-cache';
import { DexieOutbox, type Outbox } from './outbox';
import { makeOp, makeTask, newUserId } from './testing/offline-fixtures';

interface StoreUnderTest {
  cache: OfflineCache;
  outbox: Outbox;
  dispose(): Promise<void>;
}

const clock: Clock = { now: () => 5000 };
const noNotifications = { show: () => undefined };

const factories: Record<string, () => Promise<StoreUnderTest>> = {
  Dexie: async () => {
    const db = new FieldTaskOfflineDb(newUserId());
    await db.openForOwner();
    const source = { current: () => db };
    return {
      cache: new DexieOfflineCache(source, noNotifications, clock),
      outbox: new DexieOutbox(source),
      dispose: async () => {
        db.close();
        await Dexie.delete(db.name);
      },
    };
  },
  'in-memory': async () => {
    const outbox = new InMemoryOutbox();
    return {
      cache: new InMemoryOfflineCache(clock, outbox),
      outbox,
      dispose: async () => undefined,
    };
  },
};

const key = (id: number) => entityKey({ kind: 'server', id });

/** Counts emissions without timers: resolves when the n-th one arrives. */
function countEmissions(source: Observable<void>) {
  let count = 0;
  const waiters: { at: number; resolve: () => void }[] = [];
  const subscription = source.subscribe(() => {
    count++;
    waiters.filter((w) => count >= w.at).forEach((w) => w.resolve());
  });
  return {
    subscription,
    reached: (at: number) =>
      count >= at
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push({ at, resolve })),
  };
}

describe.each(Object.entries(factories))('offline store (%s)', (_name, create) => {
  let store: StoreUnderTest;

  beforeEach(async () => (store = await create()));
  afterEach(async () => store.dispose());

  describe('cache', () => {
    it('stores a server task with flags and equal server and view', async () => {
      await store.cache.putServerTask(makeTask(1), { assigned: true });

      const row = await store.cache.getTask(key(1));
      expect(row).toMatchObject({
        key: 'server:1',
        assignedToMe: 1,
        detailCached: 0,
        cachedAt: 5000,
      });
      expect(row?.view).toEqual(row?.server);
      expect(await store.cache.getTask(key(2))).toBeUndefined();
    });

    it('keeps cached notes when a list item refreshes a detail row', async () => {
      const notes = [{ id: 1, text: 'n', createdAt: '2026-12-01T09:00:00Z' }];
      await store.cache.putServerTask({ ...makeTask(1), notes }, { detail: true });
      await store.cache.putServerTask(makeTask(1, { title: 'new' }), { assigned: true });

      const row = await store.cache.getTask(key(1));
      expect(row?.server.title).toBe('new');
      expect(row?.server.notes).toEqual(notes);
      expect(row).toMatchObject({ assignedToMe: 1, detailCached: 1 });
    });

    it('keeps the optimistic view of an entity with queued ops when the server copy refreshes', async () => {
      await store.cache.putServerTask(makeTask(1), { assigned: true });
      await store.cache.setView(key(1), makeTask(1, { status: 'Done' }));
      await store.outbox.add(makeOp('op-1', key(1)));

      await store.cache.putServerTask(makeTask(1, { rowVersion: 'rv-new' }), {});

      const row = await store.cache.getTask(key(1));
      expect(row?.server.rowVersion).toBe('rv-new');
      expect(row?.view.status).toBe('Done');
    });

    it('lists only the views of tasks assigned to me', async () => {
      await store.cache.putServerTask(makeTask(1), { assigned: true });
      await store.cache.putServerTask(makeTask(2), { assigned: false, detail: true });
      await store.cache.setView(key(1), makeTask(1, { status: 'Done' }));

      expect((await store.cache.listAssigned()).map((t) => [t.id, t.status])).toEqual([
        [1, 'Done'],
      ]);
    });

    it('replaceAssigned upserts, unassigns kept rows and deletes orphans (US-2.6)', async () => {
      await store.cache.replaceAssigned(
        [1, 2, 3, 4].map((id) => makeTask(id)),
        new Set(),
      );
      await store.cache.putServerTask(makeTask(2), { detail: true }); // opened in detail: stays cached
      await store.cache.setView(key(3), makeTask(3, { status: 'Done' })); // has a queued op

      await store.cache.replaceAssigned(
        [makeTask(1, { title: 'renamed' }), makeTask(5)],
        new Set([key(3)]),
      );

      expect((await store.cache.getTask(key(1)))?.server.title).toBe('renamed');
      expect(await store.cache.getTask(key(5))).toMatchObject({ assignedToMe: 1 });
      expect(await store.cache.getTask(key(2))).toMatchObject({ assignedToMe: 0, detailCached: 1 });
      expect(await store.cache.getTask(key(3))).toMatchObject({ assignedToMe: 0 });
      expect((await store.cache.getTask(key(3)))?.view.status).toBe('Done');
      expect(await store.cache.getTask(key(4))).toBeUndefined(); // orphan
      expect((await store.cache.listAssigned()).map((t) => t.id).sort()).toEqual([1, 5]);
    });

    it('replaceAssigned keeps the view of an incoming task that has ops, resets others', async () => {
      await store.cache.replaceAssigned([makeTask(1), makeTask(2)], new Set());
      await store.cache.setView(key(1), makeTask(1, { status: 'Done' }));
      await store.cache.setView(key(2), makeTask(2, { status: 'Done' }));

      await store.cache.replaceAssigned([makeTask(1), makeTask(2)], new Set([key(1)]));

      expect((await store.cache.getTask(key(1)))?.view.status).toBe('Done');
      expect((await store.cache.getTask(key(2)))?.view.status).toBe('Assigned');
    });

    it('remapKey moves a row and ignores a missing one', async () => {
      await store.cache.putServerTask(makeTask(1), { assigned: true });

      await store.cache.remapKey(key(1), key(99));
      await store.cache.remapKey('temp:none', key(100));

      expect(await store.cache.getTask(key(1))).toBeUndefined();
      expect(await store.cache.getTask(key(99))).toMatchObject({ key: 'server:99' });
      expect(await store.cache.getTask(key(100))).toBeUndefined();
    });

    it('setView on a missing row does nothing', async () => {
      await store.cache.setView(key(1), makeTask(1));
      expect(await store.cache.getTask(key(1))).toBeUndefined();
    });

    it('round-trips meta values', async () => {
      expect(await store.cache.getMeta('assignedRefreshedAt')).toBeUndefined();
      await store.cache.setMeta('assignedRefreshedAt', 1234);
      expect(await store.cache.getMeta<number>('assignedRefreshedAt')).toBe(1234);
    });
  });

  describe('outbox', () => {
    it('assigns increasing seq and returns ops in creation order', async () => {
      const a = await store.outbox.add(makeOp('op-b', key(1)));
      const b = await store.outbox.add(makeOp('op-a', key(2)));

      expect(a.seq).toBeLessThan(b.seq!);
      expect((await store.outbox.all()).map((o) => o.opId)).toEqual(['op-b', 'op-a']);
    });

    it('rejects a duplicate opId', async () => {
      await store.outbox.add(makeOp('op-1', key(1)));
      await expect(store.outbox.add(makeOp('op-1', key(1)))).rejects.toBeDefined();
    });

    it('updates an op in place without changing its position', async () => {
      const first = await store.outbox.add(makeOp('op-1', key(1)));
      await store.outbox.add(makeOp('op-2', key(1)));

      await store.outbox.update({ ...first, status: 'failed', attempts: 3 });

      const all = await store.outbox.all();
      expect(all.map((o) => [o.opId, o.status, o.attempts])).toEqual([
        ['op-1', 'failed', 3],
        ['op-2', 'pending', 0],
      ]);
    });

    it('removes ops by id', async () => {
      await store.outbox.add(makeOp('op-1', key(1)));
      await store.outbox.add(makeOp('op-2', key(1)));
      await store.outbox.add(makeOp('op-3', key(1)));

      await store.outbox.remove(['op-1', 'op-3', 'unknown']);

      expect((await store.outbox.all()).map((o) => o.opId)).toEqual(['op-2']);
    });

    it('forEntity returns that entity ops in order', async () => {
      await store.outbox.add(makeOp('op-1', key(1)));
      await store.outbox.add(makeOp('op-2', key(2)));
      await store.outbox.add(makeOp('op-3', key(1)));

      expect((await store.outbox.forEntity(key(1))).map((o) => o.opId)).toEqual(['op-1', 'op-3']);
    });

    it('remapEntity rewrites entityRef and entityKey of that entity only', async () => {
      await store.outbox.add(makeOp('op-1', 'temp:abc'));
      await store.outbox.add(makeOp('op-2', 'temp:abc', { dependsOn: 'op-1' }));
      await store.outbox.add(makeOp('op-3', key(2)));

      await store.outbox.remapEntity({
        from: { kind: 'temp', id: 'abc' },
        to: { kind: 'server', id: 77 },
      });

      const all = await store.outbox.all();
      expect(all.map((o) => o.entityKey)).toEqual(['server:77', 'server:77', 'server:2']);
      expect(all[0].entityRef).toEqual({ kind: 'server', id: 77 });
      expect(all[1].dependsOn).toBe('op-1');
      expect(await store.outbox.forEntity('temp:abc')).toEqual([]);
    });

    it('does not let callers mutate stored ops', async () => {
      const op = makeOp('op-1', key(1));
      await store.outbox.add(op);
      op.status = 'failed';
      (await store.outbox.all())[0].attempts = 9;

      expect((await store.outbox.all())[0]).toMatchObject({ status: 'pending', attempts: 0 });
    });

    it('changes$ emits on subscribe and after add, update and remove', async () => {
      const seen = countEmissions(store.outbox.changes$);
      await seen.reached(1);

      const op = await store.outbox.add(makeOp('op-1', key(1)));
      await seen.reached(2);
      await store.outbox.update({ ...op, status: 'failed' });
      await seen.reached(3);
      await store.outbox.remove(['op-1']);
      await seen.reached(4);

      seen.subscription.unsubscribe();
    });

    it('changes$ emits an initial value for a late subscriber', async () => {
      await store.outbox.add(makeOp('op-1', key(1)));
      await expect(
        firstValueFrom(store.outbox.changes$.pipe(filter(() => true))),
      ).resolves.toBeUndefined();
    });
  });
});
