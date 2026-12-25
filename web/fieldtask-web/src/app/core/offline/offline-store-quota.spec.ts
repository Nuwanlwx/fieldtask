import type { Mock } from 'vitest';
import Dexie from 'dexie';
import { CACHE_FULL_MESSAGE, DexieOfflineCache } from './offline-cache';
import { FieldTaskOfflineDb } from './db/offline-db';
import { StorageFullError, entityKey } from './db/offline-db.models';
import { DexieOutbox } from './outbox';
import { makeOp, makeTask, newUserId } from './testing/offline-fixtures';

const quotaError = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError');
const key = (id: number) => entityKey({ kind: 'server', id });

describe('quota handling (Dexie)', () => {
  let db: FieldTaskOfflineDb;
  let notifications: { show: Mock<(message: string) => void> };
  let cache: DexieOfflineCache;
  let outbox: DexieOutbox;

  beforeEach(async () => {
    db = new FieldTaskOfflineDb(newUserId());
    await db.openForOwner();
    const source = { current: () => db };
    notifications = { show: vi.fn<(message: string) => void>() };
    cache = new DexieOfflineCache(source, notifications, { now: () => 1 });
    outbox = new DexieOutbox(source);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    db.close();
    await Dexie.delete(db.name);
  });

  describe('cache writes', () => {
    it('putServerTask notifies and does not throw', async () => {
      vi.spyOn(db.tasks, 'put').mockRejectedValue(quotaError());

      await expect(cache.putServerTask(makeTask(1), { assigned: true })).resolves.toBeUndefined();

      expect(notifications.show).toHaveBeenCalledWith(CACHE_FULL_MESSAGE);
    });

    it('replaceAssigned notifies, does not throw and leaves the old cache intact', async () => {
      await cache.replaceAssigned([makeTask(1)], new Set());
      vi.spyOn(db.tasks, 'bulkPut').mockRejectedValue(quotaError());

      await expect(cache.replaceAssigned([makeTask(2)], new Set())).resolves.toBeUndefined();

      expect(notifications.show).toHaveBeenCalledWith(CACHE_FULL_MESSAGE);
      expect((await db.tasks.toArray()).map((t) => t.key)).toEqual(['server:1']);
    });

    it('setMeta notifies on quota', async () => {
      vi.spyOn(db.meta, 'put').mockRejectedValue(quotaError());
      await cache.setMeta('x', 1);
      expect(notifications.show).toHaveBeenCalledOnce();
    });

    it('rethrows errors that are not quota errors', async () => {
      vi.spyOn(db.tasks, 'put').mockRejectedValue(new Error('boom'));

      await expect(cache.putServerTask(makeTask(1), {})).rejects.toThrow('boom');
      expect(notifications.show).not.toHaveBeenCalled();
    });
  });

  describe('outbox writes', () => {
    async function seedCache() {
      await cache.replaceAssigned([makeTask(1)], new Set()); // assigned: keep
      await cache.putServerTask(makeTask(2), { assigned: false, detail: true }); // evictable
      await cache.putServerTask(makeTask(3), { assigned: false, detail: true }); // has an op: keep
      await outbox.add(makeOp('op-existing', key(3)));
    }

    it('evicts unassigned rows without ops and retries once', async () => {
      await seedCache();
      const add = vi.spyOn(db.outbox, 'add').mockRejectedValueOnce(quotaError());

      const stored = await outbox.add(makeOp('op-new', key(1)));

      expect(add).toHaveBeenCalledTimes(2);
      expect(stored.seq).toBeDefined();
      expect((await outbox.all()).map((o) => o.opId)).toEqual(['op-existing', 'op-new']);
      expect((await db.tasks.toArray()).map((t) => t.key).sort()).toEqual(['server:1', 'server:3']);
    });

    it('throws StorageFullError when the retry still fails, and stores nothing', async () => {
      await seedCache();
      const add = vi.spyOn(db.outbox, 'add').mockRejectedValue(quotaError());

      await expect(outbox.add(makeOp('op-new', key(1)))).rejects.toBeInstanceOf(StorageFullError);

      expect(add).toHaveBeenCalledTimes(2);
      expect((await outbox.all()).map((o) => o.opId)).toEqual(['op-existing']);
    });

    it('update evicts and retries on quota too', async () => {
      await seedCache();
      const [existing] = await outbox.all();
      vi.spyOn(db.outbox, 'put').mockRejectedValueOnce(quotaError());

      await outbox.update({ ...existing, status: 'failed' });

      expect((await outbox.all())[0].status).toBe('failed');
      expect(await db.tasks.get(key(2))).toBeUndefined();
    });

    it('does not evict or retry for errors that are not quota errors', async () => {
      await seedCache();
      const add = vi.spyOn(db.outbox, 'add').mockRejectedValue(new Error('boom'));

      await expect(outbox.add(makeOp('op-new', key(1)))).rejects.toThrow('boom');

      expect(add).toHaveBeenCalledTimes(1);
      expect(await db.tasks.get(key(2))).toBeDefined();
    });
  });
});
