import Dexie from 'dexie';
import { DexieOutbox } from '../outbox';
import {
  FieldTaskOfflineDb,
  OFFLINE_DB_VERSIONS,
  OfflineDbOwnerMismatchError,
  offlineDbName,
  type OfflineDbVersion,
} from './offline-db';
import { entityKey, type CachedTask, type OutboxOp } from './offline-db.models';
import { TEST_TASK, makeOp, newUserId } from '../testing/offline-fixtures';

describe('FieldTaskOfflineDb', () => {
  const opened: FieldTaskOfflineDb[] = [];
  const names: string[] = [];

  async function open(userId: number, versions?: readonly OfflineDbVersion[]) {
    const db = new FieldTaskOfflineDb(userId, versions);
    names.push(db.name);
    opened.push(db);
    await db.openForOwner();
    return db;
  }

  afterEach(async () => {
    opened.splice(0).forEach((db) => db.close());
    await Promise.all(names.splice(0).map((name) => Dexie.delete(name)));
  });

  it('is named fieldtask-<userId> with the v1 stores and indexes (US-6.1)', async () => {
    const userId = newUserId();
    const db = await open(userId);

    expect(db.name).toBe(offlineDbName(userId));
    expect(db.name).toBe(`fieldtask-${userId}`);
    expect(db.tables.map((t) => t.name).sort()).toEqual(['meta', 'outbox', 'tasks']);
    expect(db.tasks.schema.primKey.name).toBe('key');
    expect(db.tasks.schema.indexes.map((i) => i.name)).toEqual(['assignedToMe']);
    expect(db.outbox.schema.primKey.auto).toBe(true);
    expect(db.outbox.schema.indexes.map((i) => [i.name, i.unique])).toEqual([
      ['opId', true],
      ['entityKey', false],
      ['dependsOn', false],
    ]);
  });

  it('records the owner on first open and accepts the same user afterwards', async () => {
    const userId = newUserId();
    const first = await open(userId);
    expect((await first.meta.get('owner'))?.value).toBe(userId);
    first.close();

    const second = await open(userId);
    expect(second.isOpen()).toBe(true);
  });

  it('closes and refuses a database whose owner is another user (US-6.3)', async () => {
    const userId = newUserId();
    const first = await open(userId);
    await first.meta.put({ key: 'owner', value: userId + 1 });
    first.close();

    const second = new FieldTaskOfflineDb(userId);
    opened.push(second);
    await expect(second.openForOwner()).rejects.toBeInstanceOf(OfflineDbOwnerMismatchError);
    expect(second.isOpen()).toBe(false);
  });

  it('closes its connection on versionchange so another tab is never blocked', async () => {
    const userId = newUserId();
    const v1 = await open(userId);
    const v2: OfflineDbVersion = { version: 2, stores: { extra: 'id' } };

    const upgraded = await open(userId, [...OFFLINE_DB_VERSIONS, v2]);

    expect(v1.isOpen()).toBe(false);
    expect(upgraded.isOpen()).toBe(true);
  });

  it('keeps tasks and outbox ops across a schema upgrade and adds the new store (US-6.4)', async () => {
    const userId = newUserId();
    const v1 = await open(userId);
    const key = entityKey({ kind: 'server', id: TEST_TASK.id });
    const row: CachedTask = {
      key,
      server: TEST_TASK,
      view: TEST_TASK,
      assignedToMe: 1,
      detailCached: 0,
      cachedAt: 1,
    };
    await v1.tasks.put(row);
    await new DexieOutbox({ current: () => v1 }).add(makeOp('op-1', key));
    v1.close();

    const v2: OfflineDbVersion = {
      version: 2,
      stores: { extra: 'id, tag', tasks: 'key, assignedToMe, cachedAt' },
    };
    const upgraded = await open(userId, [...OFFLINE_DB_VERSIONS, v2]);

    expect(await upgraded.tasks.get(key)).toEqual(row);
    expect((await upgraded.outbox.toArray()).map((o) => o.opId)).toEqual(['op-1']);
    expect(upgraded.tables.map((t) => t.name)).toContain('extra');
    expect(upgraded.table('extra').schema.indexes.map((i) => i.name)).toEqual(['tag']);
    expect(upgraded.tasks.schema.indexes.map((i) => i.name)).toContain('cachedAt');
    expect((await upgraded.meta.get('owner'))?.value).toBe(userId);
  });

  it('runs an upgrade function once to migrate existing rows', async () => {
    const userId = newUserId();
    const v1 = await open(userId);
    await v1.meta.put({ key: 'flag', value: 1 });
    v1.close();

    const v2: OfflineDbVersion = {
      version: 2,
      stores: {},
      upgrade: (tx) =>
        tx
          .table('meta')
          .toCollection()
          .modify((m: { value: unknown }) => {
            if (m.value === 1) m.value = 2;
          }),
    };
    const upgraded = await open(userId, [...OFFLINE_DB_VERSIONS, v2]);

    expect((await upgraded.meta.get('flag'))?.value).toBe(2);
  });

  it('keeps queued ops after close and reopen (durability, US-3.5 / US-9.4)', async () => {
    const userId = newUserId();
    const first = await open(userId);
    const added: OutboxOp[] = [];
    const outbox = new DexieOutbox({ current: () => first });
    added.push(await outbox.add(makeOp('op-1', 'server:1')));
    added.push(await outbox.add({ ...makeOp('op-2', 'server:1'), status: 'conflict' }));
    first.close();

    const second = await open(userId);
    expect(await new DexieOutbox({ current: () => second }).all()).toEqual(added);
  });
});
