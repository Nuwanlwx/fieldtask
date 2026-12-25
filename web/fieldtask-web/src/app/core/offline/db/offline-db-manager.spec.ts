import { TestBed } from '@angular/core/testing';
import Dexie from 'dexie';
import { CLOCK } from '../../clock';
import { STALE_DB_PURGE_DAYS } from '../offline.config';
import { newUserId } from '../testing/offline-fixtures';
import { OFFLINE_DB_REGISTRY_KEY, OfflineDbManager } from './offline-db-manager';

const DAY = 24 * 60 * 60 * 1000;

describe('OfflineDbManager', () => {
  let now: number;
  let manager: OfflineDbManager;
  const used: number[] = [];

  const registry = (): Record<string, number> =>
    JSON.parse(localStorage.getItem(OFFLINE_DB_REGISTRY_KEY) ?? '{}');

  async function openAndClose(userId: number, at: number) {
    used.push(userId);
    now = at;
    await manager.open(userId);
    manager.close();
  }

  beforeEach(() => {
    localStorage.clear();
    now = 1_000_000_000_000;
    TestBed.configureTestingModule({
      providers: [
        { provide: CLOCK, useValue: { now: () => now } },
        { provide: STALE_DB_PURGE_DAYS, useValue: 7 },
      ],
    });
    manager = TestBed.inject(OfflineDbManager);
  });

  afterEach(async () => {
    manager.close();
    await Promise.all(used.splice(0).map((id) => Dexie.delete(`fieldtask-${id}`)));
    localStorage.clear();
  });

  it('opens fieldtask-<userId> and records the last use in the registry (US-6.1)', async () => {
    const userId = newUserId();
    used.push(userId);

    const db = await manager.open(userId);

    expect(db.name).toBe(`fieldtask-${userId}`);
    expect(manager.current()).toBe(db);
    expect(await Dexie.exists(`fieldtask-${userId}`)).toBe(true);
    expect(registry()).toEqual({ [userId]: now });
  });

  it('stores only ids and timestamps in the registry', async () => {
    const userId = newUserId();
    used.push(userId);
    await manager.open(userId);

    for (const [id, at] of Object.entries(registry())) {
      expect(id).toMatch(/^\d+$/);
      expect(typeof at).toBe('number');
    }
  });

  it('reuses an open connection and refreshes lastUsedAt', async () => {
    const userId = newUserId();
    used.push(userId);
    const first = await manager.open(userId);
    now += 5000;

    expect(await manager.open(userId)).toBe(first);
    expect(registry()[userId]).toBe(now);
  });

  it('closes the previous user connection when another user opens', async () => {
    const a = newUserId();
    const b = newUserId();
    used.push(a, b);
    const dbA = await manager.open(a);

    const dbB = await manager.open(b);

    expect(dbA.isOpen()).toBe(false);
    expect(manager.current()).toBe(dbB);
  });

  it('current() throws when nothing is open', () => {
    expect(() => manager.current()).toThrow();
  });

  it('deleteFor deletes the database and its registry entry, closing it if open', async () => {
    const a = newUserId();
    const b = newUserId();
    used.push(a, b);
    const dbA = await manager.open(a);
    await dbA.meta.put({ key: 'x', value: 1 });

    await manager.deleteFor(a);

    expect(dbA.isOpen()).toBe(false);
    expect(await Dexie.exists(`fieldtask-${a}`)).toBe(false);
    expect(registry()[a]).toBeUndefined();
    expect(() => manager.current()).toThrow();
    // recreated empty for the same user (US-6.2: nothing survives logout)
    expect(await (await manager.open(a)).meta.get('x')).toBeUndefined();
    await manager.deleteFor(a);
    await manager.deleteFor(b); // unknown database: no error
  });

  it('purgeStale deletes only OTHER users older than N days; exactly N days is kept', async () => {
    const [stale, boundary, fresh, self] = [newUserId(), newUserId(), newUserId(), newUserId()];
    const start = 2_000_000_000_000;
    await openAndClose(stale, start - 7 * DAY - 1);
    await openAndClose(boundary, start - 7 * DAY);
    await openAndClose(fresh, start - 6 * DAY);
    await openAndClose(self, start - 30 * DAY); // current user: never purged, however old
    now = start;

    await manager.purgeStale(self);

    expect(await Dexie.exists(`fieldtask-${stale}`)).toBe(false);
    expect(await Dexie.exists(`fieldtask-${boundary}`)).toBe(true);
    expect(await Dexie.exists(`fieldtask-${fresh}`)).toBe(true);
    expect(await Dexie.exists(`fieldtask-${self}`)).toBe(true);
    expect(Object.keys(registry()).sort()).toEqual([boundary, fresh, self].map(String).sort());
  });

  it('purgeStale honours a different N', async () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: CLOCK, useValue: { now: () => now } },
        { provide: STALE_DB_PURGE_DAYS, useValue: 1 },
      ],
    });
    manager = TestBed.inject(OfflineDbManager);
    const [old, self] = [newUserId(), newUserId()];
    await openAndClose(old, 10 * DAY);
    now = 10 * DAY + DAY + 1;

    await manager.purgeStale(self);

    expect(await Dexie.exists(`fieldtask-${old}`)).toBe(false);
  });

  it('survives a corrupt registry', async () => {
    localStorage.setItem(OFFLINE_DB_REGISTRY_KEY, '{not json');
    await expect(manager.purgeStale(newUserId())).resolves.toBeUndefined();

    localStorage.setItem(OFFLINE_DB_REGISTRY_KEY, JSON.stringify({ x: 'y', 5: 'z', 6: 1 }));
    await expect(manager.purgeStale(1)).resolves.toBeUndefined();
  });
});
