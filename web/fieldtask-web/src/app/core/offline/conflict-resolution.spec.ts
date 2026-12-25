import type { TaskStatus } from '../models/task.models';
import {
  dependentChain,
  discardMine,
  keepMine,
  type ConflictResolutionDeps,
} from './conflict-resolution';
import { makeOp, makeTask } from './testing/offline-fixtures';
import { createOfflineTestBed, type OfflineTestBed } from './testing/offline-test-bed';
import {
  advance,
  detail,
  eventually,
  expectNoRequest,
  nextRequest,
  problem,
  watchSnapshots,
  type SnapshotWatcher,
} from './testing/sync-spec-kit';

/**
 * Target specs for conflict-resolution.ts (task H2, design 3.6) and SyncService.resolveConflict.
 * They use only the public API of both, the offline test bed and the repositories, so the
 * implementation is free. Names start with the requirement they cover (US-x.y =
 * docs/requirements/offline-indexeddb.md). Retry/discard of FAILED ops (Q4, US-8.8) is already
 * specified in sync.service.spec.ts ("failed ops: retry and discard"); not repeated here.
 * Fixed ids: ID_GENERATOR gives op-1, op-2, ...; a new key is any value that is not an earlier one.
 */
describe('conflict resolution', () => {
  let bed: OfflineTestBed;
  let snaps: SnapshotWatcher;

  afterEach(async () => {
    await bed?.destroy();
  });

  describe('dependentChain (pure, US-9.3)', () => {
    const op = (opId: string, key: string, dependsOn: string | null) =>
      makeOp(opId, key, { dependsOn });

    it('US-9.3: returns the root and every op that depends on it, directly or transitively', () => {
      const ops = [
        op('a', 'server:12', null),
        op('b', 'server:12', 'a'),
        op('c', 'server:12', 'b'),
        op('x', 'server:13', null),
        op('y', 'server:13', 'x'),
      ];

      expect(dependentChain(ops, 'a').sort()).toEqual(['a', 'b', 'c']);
    });

    it('US-9.3: starting in the middle leaves the earlier ops out', () => {
      const ops = [
        op('a', 'server:12', null),
        op('b', 'server:12', 'a'),
        op('c', 'server:12', 'b'),
      ];

      expect(dependentChain(ops, 'b').sort()).toEqual(['b', 'c']);
    });

    it('US-9.3: an op with no dependents is a chain of one; other entities are never included', () => {
      const ops = [op('a', 'server:12', null), op('x', 'server:13', null)];

      expect(dependentChain(ops, 'a')).toEqual(['a']);
    });
  });

  describe('direct (outbox + cache + handlers, no engine)', () => {
    const current = detail(12, { status: 'Assigned', rowVersion: 'rv-99' });
    let deps: ConflictResolutionDeps;

    async function seed(): Promise<void> {
      bed = createOfflineTestBed();
      await bed.ready;
      let counter = 0;
      deps = {
        outbox: bed.outbox,
        cache: bed.cache,
        handlers: new Map(bed.handlers.map((h) => [h.type, h])),
        newId: () => `fresh-${++counter}`,
      };
      // The engine has already stored the 409's current as the server truth (design 3.5).
      await bed.cache.putServerTask(makeTask(12), { assigned: true });
      await bed.cache.putServerTask(makeTask(13), { assigned: true });
      await bed.outbox.add(
        makeOp('op-1', 'server:12', {
          status: 'conflict',
          attempts: 3,
          nextAttemptAt: 5_000,
          idempotencyKey: 'op-1',
          payload: { status: 'Done', rowVersion: 'rv-12' },
          conflict: { current, fields: [{ label: 'Status', mine: 'Done', server: 'Assigned' }] },
        }),
      );
      await bed.cache.putServerTask(current, { assigned: true });
      await bed.cache.setView('server:12', { ...current, status: 'Done' });
    }

    const stored = async (opId: string) => (await bed.outbox.all()).find((o) => o.opId === opId);

    it('US-9.2: keepMine rebases the payload on current, rotates the key, resets to pending', async () => {
      await seed();

      await keepMine(deps, 'op-1');

      const op = (await stored('op-1'))!;
      expect(op.payload).toEqual({ status: 'Done', rowVersion: 'rv-99' });
      expect(op.idempotencyKey).toBe('fresh-1');
      expect(op.idempotencyKey).not.toBe('op-1');
      expect(op.status).toBe('pending');
      expect(op.attempts).toBe(0);
      expect(op.nextAttemptAt).toBeLessThanOrEqual(bed.clock.now()); // due now
      expect(op.conflict).toBeUndefined();
      expect(op.opId).toBe('op-1'); // dependents keep pointing at it
      expect(op.entityKey).toBe('server:12');
    });

    it('US-9.2: keepMine on an op of another task does not touch the rest of the queue', async () => {
      await seed();
      const other = await bed.outbox.add(makeOp('op-9', 'server:13', { status: 'conflict' }));

      await keepMine(deps, 'op-1');

      expect(await stored('op-9')).toEqual(other);
    });

    it('US-9.3: discardMine removes the op and the ops chained behind it, keeps other tasks', async () => {
      await seed();
      await bed.outbox.add(makeOp('op-2', 'server:12', { dependsOn: 'op-1' }));
      await bed.outbox.add(makeOp('op-3', 'server:12', { dependsOn: 'op-2' }));
      const other = await bed.outbox.add(makeOp('op-4', 'server:13'));

      await discardMine(deps, 'op-1');

      expect(await bed.outbox.all()).toEqual([other]);
    });

    it('US-9.3: discardMine shows the server version: view = server = current', async () => {
      await seed();

      await discardMine(deps, 'op-1');

      const cached = (await bed.cache.getTask('server:12'))!;
      expect(cached.view).toEqual(cached.server);
      expect(cached.view.status).toBe('Assigned');
      expect(cached.view.rowVersion).toBe('rv-99');
      expect((await bed.cache.listAssigned()).find((t) => t.id === 12)?.status).toBe('Assigned');
    });

    it('US-9.3: discardMine leaves the view of other tasks alone', async () => {
      await seed();
      await bed.outbox.add(makeOp('op-4', 'server:13'));
      await bed.cache.setView('server:13', { ...makeTask(13), status: 'Done' });

      await discardMine(deps, 'op-1');

      expect((await bed.cache.getTask('server:13'))?.view.status).toBe('Done');
    });
  });

  describe('through SyncService.resolveConflict (US-9.2, 9.3, 9.5, 9.6)', () => {
    const current = detail(12, { status: 'Assigned', rowVersion: 'rv-99', technicianName: 'Ana' });
    const statusPath = (id: number) => `/tasks/${id}/status`;
    const taken = (id: number) => nextRequest(bed, 'PUT', statusPath(id));
    const stored = async (opId: string) => (await bed.outbox.all()).find((o) => o.opId === opId);
    const keyOf = (r: { request: { request: { headers: { get(n: string): string | null } } } }) =>
      r.request.request.headers.get('Idempotency-Key');
    const bodyOf = (r: { request: { request: { body: unknown } } }) => r.request.request.body;
    const outboxIsEmpty = () => eventually(async () => expect(await bed.outbox.all()).toEqual([]));
    const statusOf = async (opId: string) => (await stored(opId))?.status;

    async function boot(taskIds = [12, 13]): Promise<void> {
      bed = createOfflineTestBed();
      await bed.ready;
      for (const id of taskIds) await bed.cache.putServerTask(makeTask(id), { assigned: true });
      snaps = watchSnapshots(bed.sync);
      await bed.sync.start(bed.userId);
    }

    /** Send and queue ops while offline (so requests are not racing), then go online. */
    async function queueThenGoOnline(...ops: [number, TaskStatus][]): Promise<void> {
      bed.connectivity.goOffline();
      for (const [id, status] of ops) {
        await bed.sync.enqueue(
          'changeStatus',
          { kind: 'server', id },
          { status, rowVersion: `rv-${id}` },
        );
      }
      bed.connectivity.goOnline();
    }

    /** op-1 (Done on task 12) hit a 409 whose current is `current`. */
    async function conflictOnTask12(): Promise<void> {
      await boot();
      await queueThenGoOnline([12, 'Done']);
      (await taken(12)).respond(409, problem(409, { current }));
      await eventually(async () => expect(await statusOf('op-1')).toBe('conflict'));
    }

    describe('keep mine', () => {
      it('US-9.2: re-sends with the server rowVersion and a NEW idempotency key', async () => {
        await conflictOnTask12();

        await bed.sync.resolveConflict('op-1', 'keepMine');

        const resend = await taken(12);
        expect(bodyOf(resend)).toEqual({ status: 'Done', rowVersion: 'rv-99' });
        const newKey = keyOf(resend);
        expect(newKey).toBeTruthy();
        expect(newKey).not.toBe('op-1');
        expect(await stored('op-1')).toMatchObject({
          opId: 'op-1',
          status: 'pending',
          attempts: 0,
          idempotencyKey: newKey,
          payload: { status: 'Done', rowVersion: 'rv-99' },
        });
        expect((await stored('op-1'))?.conflict).toBeUndefined();
        resend.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-100' }));
      });

      it('US-9.2: the conflict indicator and dialog data clear as soon as it is re-queued', async () => {
        await conflictOnTask12();

        await bed.sync.resolveConflict('op-1', 'keepMine');

        await eventually(() =>
          expect(snaps.latest()).toMatchObject({
            conflicts: [],
            byEntity: { 'server:12': 'pending' },
            pendingCount: 1,
          }),
        );
        (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-100' }));
      });

      it('US-9.2: on 2xx the op is removed, the cache holds the server result, indicators clear', async () => {
        await conflictOnTask12();
        await bed.sync.resolveConflict('op-1', 'keepMine');

        (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-100' }));

        await outboxIsEmpty();
        await eventually(async () => {
          const cached = await bed.cache.getTask('server:12');
          expect(cached?.server).toMatchObject({ status: 'Done', rowVersion: 'rv-100' });
          expect(cached?.view).toEqual(cached?.server);
        });
        await eventually(() =>
          expect(snaps.latest()).toMatchObject({
            pendingCount: 0,
            conflicts: [],
            failed: [],
            byEntity: {},
          }),
        );
        await expectNoRequest(bed);
      });

      it('US-9.2: ops queued behind the conflicted one are sent after it, rebased on its result', async () => {
        await boot();
        await queueThenGoOnline([12, 'Done'], [12, 'Assigned']);
        (await taken(12)).respond(409, problem(409, { current }));
        await eventually(async () => expect(await statusOf('op-1')).toBe('conflict'));
        await expectNoRequest(bed); // op-2 waits behind the conflict

        await bed.sync.resolveConflict('op-1', 'keepMine');
        (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-100' }));

        const next = await taken(12);
        expect(keyOf(next)).toBe('op-2');
        expect(bodyOf(next)).toEqual({ status: 'Assigned', rowVersion: 'rv-100' });
        next.respond(200, detail(12, { status: 'Assigned', rowVersion: 'rv-101' }));
        await outboxIsEmpty();
      });

      it('US-9.5: a further 409 shows the conflict again with the newer server task, and nothing loops', async () => {
        await conflictOnTask12();
        const newer = detail(12, {
          status: 'Assigned',
          rowVersion: 'rv-120',
          technicianName: 'Bo',
        });
        await bed.sync.resolveConflict('op-1', 'keepMine');

        (await taken(12)).respond(409, problem(409, { current: newer }));

        await eventually(async () =>
          expect(await stored('op-1')).toMatchObject({
            status: 'conflict',
            conflict: { current: newer },
          }),
        );
        await eventually(() =>
          expect(snaps.latest()).toMatchObject({
            pendingCount: 1,
            conflicts: [{ entityKey: 'server:12', opId: 'op-1' }],
            byEntity: { 'server:12': 'conflict' },
          }),
        );
        await advance(600_000);
        bed.sync.syncNow();
        await expectNoRequest(bed); // no automatic retry
      });

      it('US-9.5: choosing keep mine again after a second 409 uses a third, different key and the newest rowVersion', async () => {
        await conflictOnTask12();
        const newer = detail(12, { status: 'Assigned', rowVersion: 'rv-120' });
        await bed.sync.resolveConflict('op-1', 'keepMine');
        const first = await taken(12);
        const firstKey = keyOf(first);
        first.respond(409, problem(409, { current: newer }));
        await eventually(async () => expect(await statusOf('op-1')).toBe('conflict'));

        await bed.sync.resolveConflict('op-1', 'keepMine');

        const second = await taken(12);
        expect(bodyOf(second)).toEqual({ status: 'Done', rowVersion: 'rv-120' });
        expect(keyOf(second)).not.toBe(firstKey);
        expect(keyOf(second)).not.toBe('op-1');
        second.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-121' }));
        await outboxIsEmpty();
      });

      it('US-9.2: only the chosen conflict is re-queued; another task in conflict stays put', async () => {
        await boot();
        await queueThenGoOnline([12, 'Done'], [13, 'Done']);
        (await taken(12)).respond(409, problem(409, { current }));
        (await taken(13)).respond(
          409,
          problem(409, { current: detail(13, { status: 'Assigned', rowVersion: 'rv-77' }) }),
        );
        await eventually(async () => {
          expect(await statusOf('op-1')).toBe('conflict');
          expect(await statusOf('op-2')).toBe('conflict');
        });

        await bed.sync.resolveConflict('op-1', 'keepMine');
        (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-100' }));

        await eventually(async () =>
          expect((await bed.outbox.all()).map((o) => o.opId)).toEqual(['op-2']),
        );
        await advance(600_000);
        await expectNoRequest(bed);
        expect(await statusOf('op-2')).toBe('conflict');
        expect((await stored('op-2'))?.idempotencyKey).toBe('op-2');
      });
    });

    describe('discard mine', () => {
      it('US-9.3: removes the op, shows the server version, sends nothing', async () => {
        await conflictOnTask12();

        await bed.sync.resolveConflict('op-1', 'discardMine');

        expect(await bed.outbox.all()).toEqual([]);
        const cached = (await bed.cache.getTask('server:12'))!;
        expect(cached.view).toEqual(cached.server);
        expect(cached.view).toMatchObject({ status: 'Assigned', rowVersion: 'rv-99' });
        await eventually(() =>
          expect(snaps.latest()).toMatchObject({
            pendingCount: 0,
            conflicts: [],
            failed: [],
            byEntity: {},
          }),
        );
        await advance(600_000);
        await expectNoRequest(bed);
      });

      it('US-9.3: also removes every op chained behind it, and keeps other tasks', async () => {
        await boot();
        await queueThenGoOnline([12, 'Done'], [12, 'Assigned'], [12, 'Done'], [13, 'Done']);
        (await taken(12)).respond(409, problem(409, { current }));
        (await taken(13)).respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));
        await eventually(async () =>
          expect((await bed.outbox.all()).map((o) => [o.opId, o.status])).toEqual([
            ['op-1', 'conflict'],
            ['op-2', 'pending'],
            ['op-3', 'pending'],
          ]),
        );

        await bed.sync.resolveConflict('op-1', 'discardMine');

        expect(await bed.outbox.all()).toEqual([]);
        expect((await bed.cache.getTask('server:12'))?.view).toMatchObject({ status: 'Assigned' });
        expect((await bed.cache.getTask('server:13'))?.view.status).toBe('Done'); // untouched
        await advance(600_000);
        await expectNoRequest(bed);
      });

      it('US-9.3: ops of another task that are still queued survive', async () => {
        await boot();
        await queueThenGoOnline([12, 'Done'], [13, 'Done']);
        (await taken(12)).respond(409, problem(409, { current }));
        (await taken(13)).respond(503, problem(503));
        await eventually(async () => expect((await stored('op-2'))?.attempts).toBe(1));

        await bed.sync.resolveConflict('op-1', 'discardMine');

        expect((await bed.outbox.all()).map((o) => o.opId)).toEqual(['op-2']);
        expect((await bed.cache.getTask('server:13'))?.view.status).toBe('Done');
        expect((await bed.cache.getTask('server:12'))?.view.status).toBe('Assigned');
      });
    });

    describe('no resend without a choice (US-9.6)', () => {
      it('US-9.6: nothing else turns a conflict back into pending: sync, connectivity, restart, resume', async () => {
        await conflictOnTask12();
        const before = (await stored('op-1'))!;

        bed.sync.syncNow();
        bed.sync.resume();
        bed.connectivity.goOffline();
        bed.connectivity.goOnline();
        await advance(600_000);
        await bed.sync.stop();
        const restarted = bed.createSync();
        await restarted.start(bed.userId);
        await advance(600_000);

        await expectNoRequest(bed);
        expect(await stored('op-1')).toEqual(before);
      });

      it('US-9.6: retryFailed and discardFailed do not act on a conflict (only resolveConflict does)', async () => {
        await conflictOnTask12();
        const before = await bed.outbox.all();

        await bed.sync.retryFailed('op-1');
        await bed.sync.discardFailed('op-1');

        expect(await bed.outbox.all()).toEqual(before);
        await expectNoRequest(bed);
      });

      it('US-9.6: after a restart the conflict can still be resolved with a choice', async () => {
        await conflictOnTask12();
        await bed.sync.stop();
        const restarted = bed.createSync();
        await restarted.start(bed.userId);

        await restarted.resolveConflict('op-1', 'keepMine');

        const resend = await taken(12);
        expect(bodyOf(resend)).toEqual({ status: 'Done', rowVersion: 'rv-99' });
        resend.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-100' }));
        await outboxIsEmpty();
      });
    });

    describe.each(['keepMine', 'discardMine'] as const)(
      'Decision 2026-12-26 (resolveConflict): %s edge cases',
      (choice) => {
        /** Whole cached record of task 12 plus the outbox, to prove nothing changed. */
        const worldOf = async () => ({
          outbox: await bed.outbox.all(),
          task12: await bed.cache.getTask('server:12'),
          task13: await bed.cache.getTask('server:13'),
        });

        it('Decision 2026-12-26 (resolveConflict) #1: an unknown opId resolves and changes nothing', async () => {
          await conflictOnTask12();
          const before = await worldOf();

          await expect(
            bed.sync.resolveConflict('op-does-not-exist', choice),
          ).resolves.toBeUndefined();

          expect(await worldOf()).toEqual(before);
          expect(await statusOf('op-1')).toBe('conflict');
          await advance(600_000);
          await expectNoRequest(bed);
        });

        it('Decision 2026-12-26 (resolveConflict) #2: a pending op is left untouched', async () => {
          await boot();
          bed.connectivity.goOffline();
          await bed.sync.enqueue(
            'changeStatus',
            { kind: 'server', id: 12 },
            { status: 'Done', rowVersion: 'rv-12' },
          );
          const before = await worldOf();

          await expect(bed.sync.resolveConflict('op-1', choice)).resolves.toBeUndefined();

          expect(await worldOf()).toEqual(before);
          expect((await stored('op-1'))?.idempotencyKey).toBe('op-1');
          expect((await bed.cache.getTask('server:12'))?.view.status).toBe('Done');
          await expectNoRequest(bed);
        });

        it('Decision 2026-12-26 (resolveConflict) #2: a failed op is left untouched', async () => {
          await boot();
          await queueThenGoOnline([12, 'Done']);
          (await taken(12)).respond(400, problem(400));
          await eventually(async () => expect(await statusOf('op-1')).toBe('failed'));
          const before = await worldOf();

          await expect(bed.sync.resolveConflict('op-1', choice)).resolves.toBeUndefined();

          expect(await worldOf()).toEqual(before);
          expect(await statusOf('op-1')).toBe('failed');
          await advance(600_000);
          await expectNoRequest(bed);
        });

        it('Decision 2026-12-26 (resolveConflict) #3: a second call on the same op is a no-op', async () => {
          await boot();
          await queueThenGoOnline([12, 'Done'], [13, 'Done']);
          (await taken(12)).respond(409, problem(409, { current }));
          (await taken(13)).respond(503, problem(503)); // op-2 of another task stays queued
          await eventually(async () => {
            expect(await statusOf('op-1')).toBe('conflict');
            expect((await stored('op-2'))?.attempts).toBe(1);
          });

          await bed.sync.resolveConflict('op-1', choice);
          const afterFirst = await worldOf();
          const firstKey = (await stored('op-1'))?.idempotencyKey;
          const resend = choice === 'keepMine' ? await taken(12) : undefined;

          await expect(bed.sync.resolveConflict('op-1', choice)).resolves.toBeUndefined();

          expect(await worldOf()).toEqual(afterFirst);
          expect((await stored('op-1'))?.idempotencyKey).toBe(firstKey);
          expect((await stored('op-2'))?.opId).toBe('op-2');
          expect((await bed.cache.getTask('server:13'))?.view.status).toBe('Done');
          if (choice === 'keepMine') {
            expect(firstKey).not.toBe('op-1'); // rotated once, not twice
            expect(keyOf(resend!)).toBe(firstKey);
          } else {
            expect(await stored('op-1')).toBeUndefined();
          }
          await expectNoRequest(bed); // no second request for op-1
          resend?.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-100' }));
        });
      },
    );
  });
});
