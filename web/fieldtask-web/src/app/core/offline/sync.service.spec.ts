import type { TaskStatus } from '../models/task.models';
import { makeOp, makeTask } from './testing/offline-fixtures';
import {
  createOfflineTestBed,
  type OfflineTestBed,
  type OfflineTestBedOptions,
} from './testing/offline-test-bed';
import {
  advance,
  detail,
  eventually,
  expectNoRequest,
  nextRequest,
  problem,
  settle,
  watchSnapshots,
  type SnapshotWatcher,
} from './testing/sync-spec-kit';

/**
 * Engine specs for SyncService (task H1 target). They use only the public API, the offline test
 * bed (fake clock and timers, RANDOM = 0.5, ids op-1, op-2, ..., fake lock and connectivity,
 * real interceptors, HTTP test backend) and the outbox/cache repositories. Names start with the
 * requirement they cover (US-x.y = docs/requirements/offline-indexeddb.md; Q = open question).
 */
describe('SyncService', () => {
  let bed: OfflineTestBed;
  let snaps: SnapshotWatcher;

  /** Test bed + cached tasks, snapshot watcher attached, engine NOT started. */
  async function setup(options: OfflineTestBedOptions = {}, taskIds = [12, 13]): Promise<void> {
    bed = createOfflineTestBed(options);
    await bed.ready;
    for (const id of taskIds) await bed.cache.putServerTask(makeTask(id), { assigned: true });
    snaps = watchSnapshots(bed.sync);
  }

  async function boot(options: OfflineTestBedOptions = {}, taskIds = [12, 13]): Promise<void> {
    await setup(options, taskIds);
    await bed.sync.start(bed.userId);
  }

  const enq = (id: number, status: TaskStatus, rowVersion = `rv-${id}`) =>
    bed.sync.enqueue('changeStatus', { kind: 'server', id }, { status, rowVersion });
  const statusPath = (id: number) => `/tasks/${id}/status`;
  const taken = (id: number) => nextRequest(bed, 'PUT', statusPath(id));
  const stored = async (opId: string) => (await bed.outbox.all()).find((op) => op.opId === opId);
  const keyOf = (request: {
    request: { request: { headers: { get(n: string): string | null } } };
  }) => request.request.request.headers.get('Idempotency-Key');
  const bodyOf = (request: { request: { request: { body: unknown } } }) =>
    request.request.request.body;
  const outboxIsEmpty = () => eventually(async () => expect(await bed.outbox.all()).toEqual([]));

  /** Queue while offline, then go online, so the order of requests does not depend on timing. */
  async function queueOffline(...ops: [number, TaskStatus][]): Promise<void> {
    bed.connectivity.goOffline();
    for (const [id, status] of ops) await enq(id, status);
  }

  afterEach(async () => {
    await bed?.destroy();
  });

  describe('enqueue (US-3.1, 3.2, 3.3, 3.5)', () => {
    it('US-3.1: stores a durable pending op before enqueue resolves', async () => {
      await boot();
      bed.connectivity.goOffline();

      const op = await enq(12, 'Done');

      const all = await bed.outbox.all();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({
        opId: 'op-1',
        idempotencyKey: 'op-1',
        type: 'changeStatus',
        entityRef: { kind: 'server', id: 12 },
        entityKey: 'server:12',
        dependsOn: null,
        payload: { status: 'Done', rowVersion: 'rv-12' },
        status: 'pending',
        attempts: 0,
        createdAt: bed.clock.now(),
      });
      expect(op.opId).toBe('op-1');
    });

    it('US-3.1: shows the new status optimistically; the server copy keeps the old one', async () => {
      await boot();
      bed.connectivity.goOffline();

      await enq(12, 'Done');

      const cached = await bed.cache.getTask('server:12');
      expect(cached?.view.status).toBe('Done');
      expect(cached?.server.status).toBe('Assigned');
      expect((await bed.cache.listAssigned()).find((t) => t.id === 12)?.status).toBe('Done');
    });

    it('US-10.1: a queued op shows as pending in the snapshot (full shape)', async () => {
      await boot();
      bed.connectivity.goOffline();

      await enq(12, 'Done');

      await eventually(() =>
        expect(snaps.latest()).toEqual({
          pendingCount: 1,
          conflicts: [],
          failed: [],
          byEntity: { 'server:12': 'pending' },
          paused: false,
          stillTrying: false,
        }),
      );
    });

    it('US-3.3: a second op for the same task depends on the first, a third on the second', async () => {
      await boot();
      bed.connectivity.goOffline();

      const first = await enq(12, 'Done');
      const second = await enq(12, 'Assigned');
      const third = await enq(12, 'Done');

      expect(first.dependsOn).toBeNull();
      expect(second.dependsOn).toBe(first.opId);
      expect(third.dependsOn).toBe(second.opId);
      expect((await bed.outbox.all()).map((op) => op.dependsOn)).toEqual([null, 'op-1', 'op-2']);
    });

    it('US-3.3: ops for different tasks are not chained', async () => {
      await boot();
      bed.connectivity.goOffline();

      await enq(12, 'Done');
      const other = await enq(13, 'Done');

      expect(other.dependsOn).toBeNull();
    });

    it('US-3.3: the view shows the latest status of the queued ops', async () => {
      await boot();
      bed.connectivity.goOffline();

      await enq(12, 'Done');
      await enq(12, 'Assigned');
      expect((await bed.cache.getTask('server:12'))?.view.status).toBe('Assigned');

      await enq(12, 'Done');
      expect((await bed.cache.getTask('server:12'))?.view.status).toBe('Done');
    });

    it('US-3.2: online, the same op is stored and sync starts immediately', async () => {
      await boot();

      const op = await enq(12, 'Done');
      const request = await taken(12);

      expect(op).toMatchObject({ opId: 'op-1', status: 'pending', attempts: 0, dependsOn: null });
      expect(keyOf(request)).toBe('op-1');
      expect(bodyOf(request)).toEqual({ status: 'Done', rowVersion: 'rv-12' });
      expect(await stored('op-1')).toMatchObject({ status: 'pending', attempts: 0 });
      request.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-3.2: offline, the op is stored and no request is made', async () => {
      await boot();
      bed.connectivity.goOffline();

      await enq(12, 'Done');

      expect(await stored('op-1')).toMatchObject({ status: 'pending', attempts: 0 });
      await expectNoRequest(bed);
    });

    it('US-3.5: the queue, the optimistic view and the indicators are restored after a restart', async () => {
      await boot();
      bed.connectivity.goOffline();
      await enq(12, 'Done');
      await enq(13, 'Done');
      await bed.sync.stop();

      const restarted = bed.createSync();
      const watcher = watchSnapshots(restarted);
      await restarted.start(bed.userId);

      await eventually(() =>
        expect(watcher.latest()).toMatchObject({
          pendingCount: 2,
          byEntity: { 'server:12': 'pending', 'server:13': 'pending' },
        }),
      );
      expect((await bed.cache.getTask('server:12'))?.view.status).toBe('Done');
      await expectNoRequest(bed);
    });

    it('Decision 2026-12-26 #1: enqueue of an op type with no handler rejects and stores nothing', async () => {
      await boot();
      bed.connectivity.goOffline();
      await settle();
      const before = snaps.latest();

      await expect(
        bed.sync.enqueue('mystery', { kind: 'server', id: 12 }, { status: 'Done' }),
      ).rejects.toThrow();

      expect(await bed.outbox.all()).toEqual([]);
      const cached = await bed.cache.getTask('server:12');
      expect(cached?.view).toEqual(cached?.server); // no optimistic change either
      await settle();
      expect(snaps.latest()).toEqual(before);
      await expectNoRequest(bed);
    });
  });

  describe('drain order and per-task blocking (US-7.1, 7.2, 7.3)', () => {
    it('US-7.1: sends ops one at a time, in creation order', async () => {
      await boot();
      await queueOffline([12, 'Done'], [13, 'Done'], [12, 'Assigned']);
      bed.connectivity.goOnline();

      const first = await taken(12);
      await expectNoRequest(bed); // nothing else in flight: no burst
      first.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-12b' }));

      const second = await taken(13);
      await expectNoRequest(bed);
      second.respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));

      const third = await taken(12);
      expect(bodyOf(third)).toEqual({ status: 'Assigned', rowVersion: 'rv-12b' });
      third.respond(200, detail(12, { status: 'Assigned', rowVersion: 'rv-12c' }));
      await outboxIsEmpty();
    });

    it.each([
      ['failed', 400, problem(400)],
      ['conflict', 409, problem(409, { current: detail(12, { rowVersion: 'rv-99' }) })],
    ] as const)(
      'US-7.2: a %s op blocks later ops of the same task, other tasks still sync',
      async (state, status, body) => {
        await boot();
        await queueOffline([12, 'Done'], [12, 'Assigned'], [13, 'Done']);
        bed.connectivity.goOnline();

        (await taken(12)).respond(status, body);
        (await taken(13)).respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));

        await eventually(async () =>
          expect((await bed.outbox.all()).map((op) => [op.opId, op.status])).toEqual([
            ['op-1', state],
            ['op-2', 'pending'],
          ]),
        );
        await advance(600_000);
        await expectNoRequest(bed); // op-2 is never sent while op-1 is failed/in conflict
      },
    );

    it.each([
      ['failed', 400, problem(400)],
      ['conflict', 409, problem(409, { current: detail(12, { rowVersion: 'rv-99' }) })],
    ] as const)(
      'US-7.2: a %s op blocks later ops of the same task even without a dependsOn link',
      async (state, status, body) => {
        await setup();
        const payload = { status: 'Done', rowVersion: 'rv-12' };
        await bed.outbox.add(makeOp('op-a', 'server:12', { payload }));
        await bed.outbox.add(makeOp('op-b', 'server:12', { payload })); // dependsOn null
        await bed.sync.start(bed.userId);

        (await taken(12)).respond(status, body);

        await eventually(async () => expect((await stored('op-a'))?.status).toBe(state));
        await advance(600_000);
        await expectNoRequest(bed);
        expect((await stored('op-b'))?.status).toBe('pending');
      },
    );

    it('US-7.2, US-8.2: an op waiting for its retry also holds back later ops of the same task', async () => {
      await setup();
      const payload = { status: 'Done', rowVersion: 'rv-12' };
      await bed.outbox.add(makeOp('op-a', 'server:12', { payload }));
      await bed.outbox.add(makeOp('op-b', 'server:12', { payload })); // dependsOn null
      await bed.sync.start(bed.userId);

      (await taken(12)).respond(503, problem(503));
      await eventually(async () => expect((await stored('op-a'))?.attempts).toBe(1));
      await expectNoRequest(bed);

      await advance(1_500);
      const retry = await taken(12);
      expect(keyOf(retry)).toBe('op-a'); // op-a goes first again, op-b still waits
      await expectNoRequest(bed);
      retry.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      expect(keyOf(await taken(12))).toBe('op-b');
    });

    it('US-7.3: an op is not sent while the op it depends on is still queued (retrying)', async () => {
      await setup();
      await bed.outbox.add(
        makeOp('op-a', 'server:13', { payload: { status: 'Done', rowVersion: 'rv-13' } }),
      );
      await bed.outbox.add(
        makeOp('op-b', 'server:12', {
          dependsOn: 'op-a',
          payload: { status: 'Done', rowVersion: 'rv-12' },
        }),
      );
      await bed.sync.start(bed.userId);

      (await taken(13)).respond(503, problem(503));
      await eventually(async () => expect((await stored('op-a'))?.attempts).toBe(1));
      await expectNoRequest(bed); // op-b waits although its own task is not blocked

      await advance(1_500);
      (await taken(13)).respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));
      const dependent = await taken(12);
      expect(keyOf(dependent)).toBe('op-b');
      dependent.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-12b' }));
      await outboxIsEmpty();
    });

    it('US-7.3: an op stays blocked when the op it depends on failed', async () => {
      await setup();
      await bed.outbox.add(
        makeOp('op-a', 'server:13', { payload: { status: 'Done', rowVersion: 'rv-13' } }),
      );
      await bed.outbox.add(
        makeOp('op-b', 'server:12', {
          dependsOn: 'op-a',
          payload: { status: 'Done', rowVersion: 'rv-12' },
        }),
      );
      await bed.sync.start(bed.userId);

      (await taken(13)).respond(400, problem(400));
      await eventually(async () => expect((await stored('op-a'))?.status).toBe('failed'));
      await advance(600_000);

      await expectNoRequest(bed);
      expect((await stored('op-b'))?.status).toBe('pending');
    });
  });

  describe('success (US-8.1, 3.3, 10.4)', () => {
    it('US-8.1: removes the op, replaces the cache row with the server result and clears the indicator', async () => {
      await boot();
      await enq(12, 'Done');

      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));

      await outboxIsEmpty();
      await eventually(async () => {
        const cached = await bed.cache.getTask('server:12');
        expect(cached?.server).toMatchObject({ status: 'Done', rowVersion: 'rv-13' });
        expect(cached?.view).toMatchObject({ status: 'Done', rowVersion: 'rv-13' });
      });
      await eventually(() =>
        expect(snaps.latest()).toMatchObject({ pendingCount: 0, byEntity: {} }),
      );
      expect(bed.connectivity.successReports).toBeGreaterThanOrEqual(1);
    });

    it('US-3.3: after an op succeeds the dependents are rebased on its result, so chained ops do not 409', async () => {
      await boot();
      await queueOffline([12, 'Done'], [12, 'Assigned']); // both queued with rowVersion rv-12
      bed.connectivity.goOnline();

      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));

      const second = await taken(12);
      expect(bodyOf(second)).toEqual({ status: 'Assigned', rowVersion: 'rv-13' });
      expect(keyOf(second)).toBe('op-2'); // rebasing keeps the idempotency key
      expect((await stored('op-2'))?.payload).toEqual({ status: 'Assigned', rowVersion: 'rv-13' });
      await eventually(async () => {
        const cached = await bed.cache.getTask('server:12');
        expect(cached?.server).toMatchObject({ status: 'Done', rowVersion: 'rv-13' });
        expect(cached?.view.status).toBe('Assigned'); // op-2 is still replayed over the server truth
      });

      second.respond(200, detail(12, { status: 'Assigned', rowVersion: 'rv-14' }));
      await outboxIsEmpty();
      await eventually(async () =>
        expect((await bed.cache.getTask('server:12'))?.view).toMatchObject({
          status: 'Assigned',
          rowVersion: 'rv-14',
        }),
      );
    });
  });

  describe('transient errors: retry with backoff (US-8.2, 8.3, 8.9, Q6)', () => {
    it.each([408, 500, 502, 503, 504])(
      'US-8.2: status %i keeps the op pending (attempts 1), never failed',
      async (status) => {
        await boot();
        await enq(12, 'Done');

        (await taken(12)).respond(status, problem(status));

        await eventually(async () =>
          expect(await stored('op-1')).toMatchObject({ status: 'pending', attempts: 1 }),
        );
        expect(snaps.latest().failed).toEqual([]);
      },
    );

    it('US-8.2: retries at nextAttemptAt (2 s base, jitter 0.5 -> 1500 ms) with the same Idempotency-Key', async () => {
      await boot();
      await enq(12, 'Done');
      (await taken(12)).respond(503, problem(503));
      const failedAt = bed.clock.now();

      await eventually(async () =>
        expect(await stored('op-1')).toMatchObject({
          status: 'pending',
          attempts: 1,
          nextAttemptAt: failedAt + 1_500,
        }),
      );
      await advance(1_499);
      await expectNoRequest(bed);

      await advance(1);
      const retry = await taken(12);
      expect(keyOf(retry)).toBe('op-1');
      expect(bodyOf(retry)).toEqual({ status: 'Done', rowVersion: 'rv-12' });
      retry.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-8.2: the same Idempotency-Key and body are sent on every retry', async () => {
      await boot();
      await enq(12, 'Done');
      const seen: { key: string | null; body: unknown }[] = [];

      for (let attempt = 0; attempt < 3; attempt++) {
        const request = await taken(12);
        seen.push({ key: keyOf(request), body: bodyOf(request) });
        if (attempt < 2) {
          request.respond(503, problem(503));
          await eventually(async () => expect((await stored('op-1'))?.attempts).toBe(attempt + 1));
          await advance(300_000);
        } else {
          request.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
        }
      }

      const expected = { key: 'op-1', body: { status: 'Done', rowVersion: 'rv-12' } };
      expect(seen).toEqual([expected, expected, expected]);
      await outboxIsEmpty();
    });

    it('US-8.2, Q6: the delay doubles on consecutive failures and is capped at 5 minutes', async () => {
      await boot();
      await enq(12, 'Done');
      const delays: number[] = [];

      for (let failure = 1; failure <= 10; failure++) {
        (await taken(12)).respond(503, problem(503));
        await eventually(async () => expect((await stored('op-1'))?.attempts).toBe(failure));
        delays.push((await stored('op-1'))!.nextAttemptAt - bed.clock.now());
        await advance(300_000);
      }

      // base 2000 * 2^(n-1), capped at 300000; equal jitter at random 0.5 = 0.75 * base
      expect(delays).toEqual([
        1_500, 3_000, 6_000, 12_000, 24_000, 48_000, 96_000, 192_000, 225_000, 225_000,
      ]);
    });

    it('US-8.2: status 0 reports a network failure, keeps the op and retries once online again', async () => {
      await boot();
      await enq(12, 'Done');

      (await taken(12)).networkError();

      await eventually(() => expect(bed.connectivity.networkFailureReports).toBe(1));
      expect(await stored('op-1')).toMatchObject({ status: 'pending', attempts: 1 });
      expect(snaps.latest().failed).toEqual([]);

      await advance(10_000); // the backoff has elapsed but the browser is still offline
      await expectNoRequest(bed);

      bed.connectivity.goOnline();
      const retry = await taken(12);
      expect(keyOf(retry)).toBe('op-1');
      retry.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-8.2: coming back online does not skip the backoff of an op that just failed', async () => {
      await boot();
      await enq(12, 'Done');
      (await taken(12)).networkError();
      await eventually(() => expect(bed.connectivity.networkFailureReports).toBe(1));

      bed.connectivity.goOnline();
      await expectNoRequest(bed);

      await advance(1_500);
      const retry = await taken(12);
      retry.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-8.2: a 503 on one task does not hold back other tasks', async () => {
      await boot();
      await queueOffline([12, 'Done'], [13, 'Done']);
      bed.connectivity.goOnline();

      (await taken(12)).respond(503, problem(503));

      (await taken(13)).respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));
      await eventually(async () =>
        expect((await bed.outbox.all()).map((op) => op.opId)).toEqual(['op-1']),
      );
    });

    it('US-8.3: 429 with Retry-After seconds is not retried earlier', async () => {
      await boot();
      await enq(12, 'Done');
      (await taken(12)).respond(429, problem(429), { 'Retry-After': '30' });
      const failedAt = bed.clock.now();

      await eventually(async () =>
        expect((await stored('op-1'))?.nextAttemptAt).toBe(failedAt + 30_000),
      );
      await advance(29_999);
      await expectNoRequest(bed);

      await advance(1);
      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-8.3: 503 with a Retry-After HTTP-date is not retried earlier', async () => {
      await boot();
      await enq(12, 'Done');
      const retryAt = new Date(bed.clock.now() + 60_000).toUTCString();
      (await taken(12)).respond(503, problem(503), { 'Retry-After': retryAt });

      await eventually(async () => expect((await stored('op-1'))?.attempts).toBe(1));
      await advance(59_999);
      await expectNoRequest(bed);

      await advance(1);
      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-8.3: a Retry-After shorter than the backoff does not shorten it', async () => {
      await boot();
      await enq(12, 'Done');
      (await taken(12)).respond(503, problem(503), { 'Retry-After': '1' });

      await advance(1_499);
      await expectNoRequest(bed);
      await advance(1);
      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-8.3, NFR rate limiting: a 429 holds back the whole queue until the retry time', async () => {
      await boot();
      await queueOffline([12, 'Done'], [13, 'Done']);
      bed.connectivity.goOnline();

      (await taken(12)).respond(429, problem(429), { 'Retry-After': '10' });
      await eventually(async () => expect((await stored('op-1'))?.attempts).toBe(1));
      await expectNoRequest(bed); // task 13 is not sent while the server asks us to slow down

      await advance(9_999);
      await expectNoRequest(bed);

      await advance(1);
      const again = await taken(12); // op-1 is first in creation order
      expect(keyOf(again)).toBe('op-1');
      await expectNoRequest(bed);
      again.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-12b' }));
      (await taken(13)).respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));
      await outboxIsEmpty();
    });

    it('US-8.3: a 429 without Retry-After also holds the queue for the backoff time', async () => {
      await boot();
      await queueOffline([12, 'Done'], [13, 'Done']);
      bed.connectivity.goOnline();

      (await taken(12)).respond(429, problem(429));
      await eventually(async () => expect((await stored('op-1'))?.attempts).toBe(1));

      await advance(1_499);
      await expectNoRequest(bed);
      await advance(1);
      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-12b' }));
      (await taken(13)).respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));
      await outboxIsEmpty();
    });

    it('US-8.9, Q6: shows "still trying" from the 10th attempt and never marks the op failed', async () => {
      await boot();
      await enq(12, 'Done');

      for (let failure = 1; failure <= 10; failure++) {
        (await taken(12)).respond(503, problem(503));
        await eventually(async () => expect((await stored('op-1'))?.attempts).toBe(failure));
        expect((await stored('op-1'))?.status).toBe('pending');
        await eventually(() => {
          expect(snaps.latest().stillTrying).toBe(failure >= 10);
          expect(snaps.latest().failed).toEqual([]);
        });
        await advance(300_000);
      }

      // The op is still being retried after the warning; success clears it.
      const next = await taken(12);
      next.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
      await eventually(() => expect(snaps.latest().stillTrying).toBe(false));
    });

    it('Decision 2026-12-26 #2: status 0 stops the drain pass; other tasks wait until online again', async () => {
      await boot();
      await queueOffline([12, 'Done'], [13, 'Done']);
      bed.connectivity.goOnline();

      (await taken(12)).networkError();
      await eventually(() => expect(bed.connectivity.networkFailureReports).toBe(1));

      await settle();
      await expectNoRequest(bed); // task 13 is not tried while the device is offline
      expect(await stored('op-2')).toMatchObject({ status: 'pending', attempts: 0 });

      bed.connectivity.goOnline(); // op-1 is still in its backoff; op-2 is due
      const second = await taken(13);
      expect(keyOf(second)).toBe('op-2');
      second.respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));
      await eventually(async () =>
        expect((await bed.outbox.all()).map((op) => op.opId)).toEqual(['op-1']),
      );
    });
  });

  describe('401: pause and resume (US-8.4, 8.5)', () => {
    async function pauseOnFirstOfTwo(): Promise<void> {
      await boot();
      await queueOffline([12, 'Done'], [13, 'Done']);
      bed.connectivity.goOnline();
      (await taken(12)).respond(401, problem(401));
      await eventually(() => expect(snaps.latest().paused).toBe(true));
    }

    it('US-8.4: pauses, keeps the whole queue and does not end the session', async () => {
      await pauseOnFirstOfTwo();

      expect(bed.auth.expireSession).not.toHaveBeenCalled();
      expect(bed.auth.logout).not.toHaveBeenCalled();
      expect((await bed.outbox.all()).map((op) => [op.opId, op.status])).toEqual([
        ['op-1', 'pending'],
        ['op-2', 'pending'],
      ]);
      expect(snaps.latest().pendingCount).toBe(2);
      await expectNoRequest(bed); // task 13 is not sent either
    });

    it('US-8.4: stays paused through timers, syncNow and connectivity changes', async () => {
      await pauseOnFirstOfTwo();

      await advance(600_000);
      bed.sync.syncNow();
      bed.connectivity.goOffline();
      bed.connectivity.goOnline();

      await expectNoRequest(bed);
      expect(snaps.latest().paused).toBe(true);
    });

    it('US-8.5: resume() continues with the existing queue, same keys, then clears paused', async () => {
      await pauseOnFirstOfTwo();
      await advance(600_000);

      bed.sync.resume();

      const again = await taken(12);
      expect(keyOf(again)).toBe('op-1');
      again.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-12b' }));
      (await taken(13)).respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));
      await outboxIsEmpty();
      await eventually(() =>
        expect(snaps.latest()).toMatchObject({ paused: false, pendingCount: 0 }),
      );
    });
  });

  describe('permanent failures (US-8.6, 8.8)', () => {
    it.each([400, 403, 404, 422, 418])(
      'US-8.6: status %i marks the op failed with the server detail and correlation id',
      async (status) => {
        await boot();
        await enq(12, 'Done');

        (await taken(12)).respond(status, problem(status));

        await eventually(async () => {
          const op = await stored('op-1');
          expect(op?.status).toBe('failed');
          expect(op?.lastError).toEqual({
            status,
            title: `Problem ${status}`,
            detail: `detail ${status}`,
            correlationId: `corr-${status}`,
          });
        });
        await eventually(() =>
          expect(snaps.latest()).toMatchObject({
            pendingCount: 1,
            failed: [
              {
                entityKey: 'server:12',
                opId: 'op-1',
                type: 'changeStatus',
                status,
                detail: `detail ${status}`,
                correlationId: `corr-${status}`,
              },
            ],
            byEntity: { 'server:12': 'failed' },
          }),
        );
        await advance(600_000);
        await expectNoRequest(bed); // a failed op is never resent automatically
      },
    );

    it('US-8.6: a failure without a ProblemDetails body still records the status', async () => {
      await boot();
      await enq(12, 'Done');

      (await taken(12)).respond(400, null);

      await eventually(async () => {
        const op = await stored('op-1');
        expect(op?.status).toBe('failed');
        expect(op?.lastError).toMatchObject({ status: 400 });
      });
      await eventually(() => expect(snaps.latest().failed).toHaveLength(1));
      expect(snaps.latest().failed[0].detail || null).toBeNull();
      expect(snaps.latest().failed[0].correlationId || null).toBeNull();
    });

    it('US-7.5: an op type with no handler is failed with a clear reason and blocks only its task', async () => {
      await setup();
      await bed.outbox.add(makeOp('op-x', 'server:12', { type: 'mystery' }));
      await bed.outbox.add(
        makeOp('op-y', 'server:13', { payload: { status: 'Done', rowVersion: 'rv-13' } }),
      );
      await bed.outbox.add(
        makeOp('op-z', 'server:12', {
          dependsOn: 'op-x',
          payload: { status: 'Done', rowVersion: 'rv-12' },
        }),
      );
      await bed.sync.start(bed.userId);

      (await taken(13)).respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));

      await eventually(async () => {
        const op = await stored('op-x');
        expect(op?.status).toBe('failed');
        expect(JSON.stringify(op?.lastError)).toContain("No handler for op type 'mystery'");
      });
      expect((await stored('op-z'))?.status).toBe('pending');
      await expectNoRequest(bed); // nothing was sent for the unknown type or the op behind it
    });
  });

  describe('conflict (US-8.7, 9.4, 9.6)', () => {
    const current = detail(12, { status: 'Assigned', rowVersion: 'rv-99', technicianName: 'Ana' });

    async function conflictOnTask12(): Promise<void> {
      await boot();
      await enq(12, 'Done');
      (await taken(12)).respond(409, problem(409, { current }));
      await eventually(async () => expect((await stored('op-1'))?.status).toBe('conflict'));
    }

    const describeFields = (op: NonNullable<Awaited<ReturnType<typeof stored>>>) =>
      bed.handlers.find((h) => h.type === 'changeStatus')!.describeConflict(op, current);

    it('US-8.7: 409 marks the op conflict with the server task and the handler fields, and refreshes the cache', async () => {
      await conflictOnTask12();

      const op = (await stored('op-1'))!;
      expect(op.conflict?.current).toEqual(current);
      expect(op.conflict?.fields).toEqual(describeFields(op));
      expect(op.conflict?.fields.length).toBeGreaterThanOrEqual(1);
      await eventually(async () =>
        expect((await bed.cache.getTask('server:12'))?.server).toMatchObject({
          rowVersion: 'rv-99',
        }),
      );
      await eventually(() =>
        expect(snaps.latest()).toMatchObject({
          pendingCount: 1,
          conflicts: [{ entityKey: 'server:12', opId: 'op-1', fields: describeFields(op) }],
          byEntity: { 'server:12': 'conflict' },
        }),
      );
    });

    it('US-9.6: a conflicted op is never resent automatically', async () => {
      await conflictOnTask12();

      await advance(600_000);
      bed.sync.syncNow();
      bed.connectivity.goOffline();
      bed.connectivity.goOnline();

      await expectNoRequest(bed);
      expect((await stored('op-1'))?.status).toBe('conflict');
    });

    it('US-9.4: an unresolved conflict is still there, and still not sent, after a restart', async () => {
      await conflictOnTask12();
      const before = (await stored('op-1'))!;
      await bed.sync.stop();

      const restarted = bed.createSync();
      const watcher = watchSnapshots(restarted);
      await restarted.start(bed.userId);

      await eventually(() =>
        expect(watcher.latest().conflicts).toEqual([
          { entityKey: 'server:12', opId: 'op-1', fields: describeFields(before) },
        ]),
      );
      expect(await stored('op-1')).toMatchObject({ status: 'conflict', conflict: { current } });
      await expectNoRequest(bed);
    });

    it('Decision 2026-12-26 #3: a conflicted op keeps the optimistic view and the indicator until resolved', async () => {
      await conflictOnTask12();
      await eventually(async () =>
        expect((await bed.cache.getTask('server:12'))?.server).toMatchObject({
          rowVersion: 'rv-99',
        }),
      );

      const cached = await bed.cache.getTask('server:12');
      expect(cached?.view.status).toBe('Done'); // mine, although the server says Assigned
      expect(cached?.server.status).toBe('Assigned');
      expect((await bed.cache.listAssigned()).find((t) => t.id === 12)?.status).toBe('Done');
      await advance(600_000);
      expect((await bed.cache.getTask('server:12'))?.view.status).toBe('Done');
      expect(snaps.latest().byEntity).toEqual({ 'server:12': 'conflict' });
    });
    it.each([
      ['no current property', problem(409)],
      ['an empty body', null],
    ] as const)(
      'Decision 2026-12-26 #4: a 409 with %s fails the op with lastError, no conflict',
      async (_name, body) => {
        await boot();
        await enq(12, 'Done');

        (await taken(12)).respond(409, body);

        await eventually(async () => {
          const op = await stored('op-1');
          expect(op?.status).toBe('failed');
          expect(op?.lastError).toMatchObject({ status: 409 });
          expect(op?.conflict).toBeUndefined();
        });
        await eventually(() =>
          expect(snaps.latest()).toMatchObject({
            conflicts: [],
            failed: [{ entityKey: 'server:12', opId: 'op-1', status: 409 }],
            byEntity: { 'server:12': 'failed' },
          }),
        );
        await advance(600_000);
        await expectNoRequest(bed); // not resent automatically
      },
    );
    it.todo(
      'US-9.2, 9.3, 9.5: resolveConflict keepMine / discardMine is specified by B8 (conflict-resolution.spec.ts), not here',
    );
  });

  describe('crash durability and idempotency (US-7.7)', () => {
    it('US-7.7: an op in flight is persisted as plain pending, never as in flight', async () => {
      await boot();
      const queued = await enq(12, 'Done');

      const inFlight = await taken(12);

      const all = await bed.outbox.all(); // no in-flight marker, no attempt count, nothing rescheduled
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({
        opId: 'op-1',
        status: 'pending',
        attempts: 0,
        nextAttemptAt: queued.nextAttemptAt,
        idempotencyKey: 'op-1',
      });
      expect(all[0].lastError).toBeUndefined();
      inFlight.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-7.7: after a crash a new engine resends the op with the SAME idempotency key', async () => {
      await boot();
      await enq(12, 'Done');
      await taken(12); // sent, the answer never arrives: the tab "crashes"
      await bed.sync.stop();

      const restarted = bed.createSync();
      await restarted.start(bed.userId);

      const resent = await taken(12);
      expect(keyOf(resent)).toBe('op-1');
      expect(bodyOf(resent)).toEqual({ status: 'Done', rowVersion: 'rv-12' });
      resent.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-7.7: an op found in the outbox at start is sent with the key it was stored with', async () => {
      await setup();
      await bed.outbox.add(
        makeOp('op-9', 'server:12', {
          idempotencyKey: 'key-9',
          payload: { status: 'Done', rowVersion: 'rv-12' },
        }),
      );

      await bed.sync.start(bed.userId);

      const request = await taken(12);
      expect(keyOf(request)).toBe('key-9');
      request.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });
  });

  describe('connectivity triggers (US-7.1)', () => {
    it('US-7.1: offline nothing is sent; the online event drains the queue', async () => {
      await boot();
      bed.connectivity.goOffline();
      await enq(12, 'Done');

      await expectNoRequest(bed);
      bed.sync.syncNow();
      await expectNoRequest(bed);

      bed.connectivity.goOnline();
      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-7.1: start() while offline sends nothing; going online drains ops queued earlier', async () => {
      await setup();
      bed.connectivity.goOffline();
      await bed.outbox.add(
        makeOp('op-9', 'server:12', { payload: { status: 'Done', rowVersion: 'rv-12' } }),
      );

      await bed.sync.start(bed.userId);
      await expectNoRequest(bed);

      bed.connectivity.goOnline();
      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-7.1: start() drains the queue left by an earlier session', async () => {
      await setup();
      await bed.outbox.add(
        makeOp('op-9', 'server:12', { payload: { status: 'Done', rowVersion: 'rv-12' } }),
      );

      await bed.sync.start(bed.userId);

      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });
  });

  describe('single tab: sync lock (US-7.4)', () => {
    it('US-7.4: without the lock ops are stored but nothing is sent; granting the lock drains', async () => {
      await boot({ lockAutoGrant: false });

      await enq(12, 'Done'); // any tab may queue
      expect(await bed.outbox.all()).toHaveLength(1);
      bed.sync.syncNow();
      await expectNoRequest(bed);

      bed.lock.grant();

      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-7.4: when the lock is taken away the engine stops sending; getting it back resumes', async () => {
      await boot();
      await enq(12, 'Done');
      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();

      bed.lock.revoke();
      await enq(13, 'Done');
      bed.sync.syncNow();
      await expectNoRequest(bed);

      bed.lock.grant();
      (await taken(13)).respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));
      await outboxIsEmpty();
    });

    it('US-7.4: ops queued by another tab (outbox changes) are drained by the lock holder', async () => {
      await boot();

      await bed.outbox.add(
        makeOp('op-ext', 'server:12', { payload: { status: 'Done', rowVersion: 'rv-12' } }),
      );

      const request = await taken(12);
      expect(keyOf(request)).toBe('op-ext');
      request.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await outboxIsEmpty();
    });

    it('US-7.4: a tab that does not hold the lock ignores outbox changes from other tabs', async () => {
      await boot({ lockAutoGrant: false });

      await bed.outbox.add(
        makeOp('op-ext', 'server:12', { payload: { status: 'Done', rowVersion: 'rv-12' } }),
      );

      await expectNoRequest(bed);
    });

    it('US-7.4: start() holds the lock and stop() releases it', async () => {
      await boot();
      expect(bed.lock.held).toBe(true);

      await bed.sync.stop();

      expect(bed.lock.held).toBe(false);
    });

    it('US-7.4: stop() cancels the pending retry timer', async () => {
      await boot();
      await enq(12, 'Done');
      (await taken(12)).respond(503, problem(503));
      await eventually(async () => expect((await stored('op-1'))?.attempts).toBe(1));

      await bed.sync.stop();
      await advance(600_000);

      await expectNoRequest(bed);
      expect(await stored('op-1')).toMatchObject({ status: 'pending' }); // the op is kept
    });
  });

  describe('failed ops: retry and discard (Q4, US-8.8)', () => {
    /** op-1 (503 then 403 -> failed, attempts > 0) with op-2 queued behind it for the same task. */
    async function failedWithDependent(): Promise<void> {
      await boot();
      await queueOffline([12, 'Done'], [12, 'Assigned']);
      bed.connectivity.goOnline();
      (await taken(12)).respond(503, problem(503));
      await eventually(async () => expect((await stored('op-1'))?.attempts).toBe(1));
      await advance(1_500);
      (await taken(12)).respond(403, problem(403));
      await eventually(async () => expect((await stored('op-1'))?.status).toBe('failed'));
      await expectNoRequest(bed);
    }

    it('Q4: retryFailed re-queues the op as pending with attempts 0 and a NEW idempotency key, and sends it', async () => {
      await failedWithDependent();

      await bed.sync.retryFailed('op-1');

      const retry = await taken(12);
      const newKey = keyOf(retry);
      expect(newKey).toBeTruthy();
      expect(newKey).not.toBe('op-1');
      expect(bodyOf(retry)).toEqual({ status: 'Done', rowVersion: 'rv-12' });
      expect(await stored('op-1')).toMatchObject({
        status: 'pending',
        attempts: 0,
        idempotencyKey: newKey,
      });
      retry.respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
    });

    it('Q4: after a retry succeeds, the ops queued behind it are sent, rebased', async () => {
      await failedWithDependent();

      await bed.sync.retryFailed('op-1');
      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));

      const next = await taken(12);
      expect(keyOf(next)).toBe('op-2');
      expect(bodyOf(next)).toEqual({ status: 'Assigned', rowVersion: 'rv-13' });
      next.respond(200, detail(12, { status: 'Assigned', rowVersion: 'rv-14' }));
      await outboxIsEmpty();
    });

    it('Q4: discardFailed removes the op and every op chained behind it, and recomputes the view', async () => {
      await boot();
      await queueOffline([12, 'Done'], [12, 'Assigned'], [12, 'Done'], [13, 'Done']);
      bed.connectivity.goOnline();
      (await taken(12)).respond(400, problem(400));
      (await taken(13)).respond(200, detail(13, { status: 'Done', rowVersion: 'rv-13b' }));
      await eventually(async () =>
        expect((await bed.outbox.all()).map((op) => [op.opId, op.status])).toEqual([
          ['op-1', 'failed'],
          ['op-2', 'pending'],
          ['op-3', 'pending'],
        ]),
      );
      expect((await bed.cache.getTask('server:12'))?.view.status).toBe('Done');

      await bed.sync.discardFailed('op-1');

      expect(await bed.outbox.all()).toEqual([]);
      const cached = await bed.cache.getTask('server:12');
      expect(cached?.view).toEqual(cached?.server); // back to the server truth
      expect(cached?.view.status).toBe('Assigned');
      await eventually(() =>
        expect(snaps.latest()).toMatchObject({ pendingCount: 0, failed: [], byEntity: {} }),
      );
      await expectNoRequest(bed);
    });

    it('Q4: discardFailed keeps the ops of other tasks and replays the remaining ops into the view', async () => {
      await boot();
      await queueOffline([13, 'Done'], [12, 'Done']);
      bed.connectivity.goOnline();
      (await taken(13)).respond(400, problem(400));
      (await taken(12)).respond(503, problem(503)); // op-2 stays queued
      await eventually(async () => expect((await stored('op-2'))?.attempts).toBe(1));

      await bed.sync.discardFailed('op-1');

      expect((await bed.outbox.all()).map((op) => op.opId)).toEqual(['op-2']);
      expect((await bed.cache.getTask('server:13'))?.view.status).toBe('Assigned');
      expect((await bed.cache.getTask('server:12'))?.view.status).toBe('Done');
    });

    describe.each(['retryFailed', 'discardFailed'] as const)(
      'Decision 2026-12-26 #5: %s on an unknown or not-failed op is a no-op',
      (method) => {
        it('an unknown opId resolves and changes nothing', async () => {
          await boot();
          bed.connectivity.goOffline();
          await enq(12, 'Done');
          const before = await bed.outbox.all();

          await expect(bed.sync[method]('op-does-not-exist')).resolves.toBeUndefined();

          expect(await bed.outbox.all()).toEqual(before);
          expect((await bed.cache.getTask('server:12'))?.view.status).toBe('Done');
          await expectNoRequest(bed);
        });

        it('a pending op is left untouched', async () => {
          await boot();
          bed.connectivity.goOffline();
          await enq(12, 'Done');
          const before = await bed.outbox.all();

          await expect(bed.sync[method]('op-1')).resolves.toBeUndefined();

          expect(await bed.outbox.all()).toEqual(before);
          expect((await bed.cache.getTask('server:12'))?.view.status).toBe('Done');
          await expectNoRequest(bed);
        });

        it('a conflicted op is left untouched', async () => {
          await boot();
          await enq(12, 'Done');
          const current = detail(12, { status: 'Assigned', rowVersion: 'rv-99' });
          (await taken(12)).respond(409, problem(409, { current }));
          await eventually(async () => expect((await stored('op-1'))?.status).toBe('conflict'));
          const before = await bed.outbox.all();

          await expect(bed.sync[method]('op-1')).resolves.toBeUndefined();

          expect(await bed.outbox.all()).toEqual(before);
          expect((await bed.cache.getTask('server:12'))?.view.status).toBe('Done');
          await expectNoRequest(bed);
        });
      },
    );
  });

  describe('snapshot$ (US-8.4, 8.9, 10.2, 11.3)', () => {
    it('US-11.3: pendingCount counts pending, failed and conflict ops; byEntity uses conflict > failed > pending', async () => {
      await boot({}, [12, 13, 14]);
      await queueOffline(
        [12, 'Done'],
        [12, 'Assigned'],
        [13, 'Done'],
        [13, 'Assigned'],
        [14, 'Done'],
      );
      bed.connectivity.goOnline();

      const current = detail(12, { rowVersion: 'rv-99' });
      (await taken(12)).respond(409, problem(409, { current }));
      (await taken(13)).respond(400, problem(400));
      (await taken(14)).respond(503, problem(503));

      await eventually(() =>
        expect(snaps.latest()).toMatchObject({
          pendingCount: 5,
          byEntity: { 'server:12': 'conflict', 'server:13': 'failed', 'server:14': 'pending' },
          paused: false,
          stillTrying: false,
        }),
      );
      expect(snaps.latest().conflicts.map((c) => c.opId)).toEqual(['op-1']);
      expect(snaps.latest().failed.map((f) => f.opId)).toEqual(['op-3']);
    });

    it('US-10.4: the indicator of a task disappears when its last op syncs', async () => {
      await boot();
      await enq(12, 'Done');
      await eventually(() => expect(snaps.latest().byEntity).toEqual({ 'server:12': 'pending' }));

      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));

      await eventually(() =>
        expect(snaps.latest()).toMatchObject({ pendingCount: 0, byEntity: {} }),
      );
    });

    it('US-8.4: paused is true after a 401 and false again after resume()', async () => {
      await boot();
      await enq(12, 'Done');
      (await taken(12)).respond(401, problem(401));
      await eventually(() => expect(snaps.latest().paused).toBe(true));

      bed.sync.resume();

      await eventually(() => expect(snaps.latest().paused).toBe(false));
      (await taken(12)).respond(200, detail(12, { status: 'Done', rowVersion: 'rv-13' }));
      await settle();
    });

    it('Decision 2026-12-26 #6: a late subscriber immediately gets the latest snapshot', async () => {
      await boot();
      bed.connectivity.goOffline();
      await enq(12, 'Done');
      await eventually(() => expect(snaps.latest().pendingCount).toBe(1));
      await settle();

      const late = watchSnapshots(bed.sync); // subscribes after the value was published

      expect(late.history).toHaveLength(1); // replayed synchronously, no wait
      expect(late.latest()).toEqual(snaps.latest());
      expect(late.latest()).toMatchObject({
        pendingCount: 1,
        byEntity: { 'server:12': 'pending' },
      });
    });

    it('Decision 2026-12-26 #6: before start() snapshot$ may emit, but only the empty snapshot', async () => {
      await setup(); // engine not started
      await settle();

      for (const snapshot of snaps.history) {
        expect(snapshot).toEqual({
          pendingCount: 0,
          conflicts: [],
          failed: [],
          byEntity: {},
          paused: false,
          stillTrying: false,
        });
      }
    });
  });
});
