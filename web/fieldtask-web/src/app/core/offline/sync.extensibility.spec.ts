import { FakeNoteHandler } from './testing/fake-note.handler';
import { makeOp, makeTask } from './testing/offline-fixtures';
import { createOfflineTestBed, type OfflineTestBed } from './testing/offline-test-bed';
import {
  advance,
  detail,
  eventually,
  nextRequest,
  problem,
  ScriptedServer,
  watchSnapshots,
  type SnapshotWatcher,
} from './testing/sync-spec-kit';

/**
 * US-12.1 / 12.3 / 12.4, US-7.6 (design 4.3): a second op type, registered like any other, runs
 * end to end through the same engine with no engine change. The status handler and FakeNoteHandler
 * share one registry. (The handler contract for FakeNoteHandler runs in fake-note.handler.spec.ts.)
 */
describe('SyncService with a second op type (extensibility)', () => {
  let bed: OfflineTestBed;
  let snaps: SnapshotWatcher;

  const T1 = { kind: 'server', id: 1 } as const;
  const T2 = { kind: 'server', id: 2 } as const;
  const T3 = { kind: 'server', id: 3 } as const;
  const note = (id: number, text: string) => ({ id, text, createdAt: '2026-12-24T09:00:00Z' });
  const stored = async (opId: string) => (await bed.outbox.all()).find((op) => op.opId === opId);

  async function setup(taskIds: number[] = [1, 2, 3]): Promise<void> {
    bed = createOfflineTestBed({ extraHandlers: [FakeNoteHandler] });
    await bed.ready;
    for (const id of taskIds) await bed.cache.putServerTask(makeTask(id), { assigned: true });
    snaps = watchSnapshots(bed.sync);
  }

  /** changeStatus T1, fakeNote T1, fakeNote T2, changeStatus T3, queued while offline. */
  async function queueMixed(): Promise<void> {
    await bed.sync.start(bed.userId);
    bed.connectivity.goOffline();
    await bed.sync.enqueue('changeStatus', T1, { status: 'Done', rowVersion: 'rv-1' });
    await bed.sync.enqueue('fakeNote', T1, { text: 'filter replaced', rowVersion: 'rv-1' });
    await bed.sync.enqueue('fakeNote', T2, { text: 'second visit', rowVersion: 'rv-2' });
    await bed.sync.enqueue('changeStatus', T3, { status: 'Done', rowVersion: 'rv-3' });
  }

  afterEach(async () => {
    await bed?.destroy();
  });

  it('US-12.4: the status handler and the fake handler live in the same registry', async () => {
    await setup();

    expect(bed.handlers.map((handler) => handler.type)).toEqual(['changeStatus', 'fakeNote']);
  });

  it('US-12.1: ops of both types are queued, chained per task and shown optimistically', async () => {
    await setup();

    await queueMixed();

    const ops = await bed.outbox.all();
    expect(ops.map((op) => [op.opId, op.type, op.entityKey, op.dependsOn])).toEqual([
      ['op-1', 'changeStatus', 'server:1', null],
      ['op-2', 'fakeNote', 'server:1', 'op-1'],
      ['op-3', 'fakeNote', 'server:2', null],
      ['op-4', 'changeStatus', 'server:3', null],
    ]);
    const view = (await bed.cache.getTask('server:1'))?.view;
    expect(view?.status).toBe('Done'); // both ops replayed, in order, over the server copy
    expect(view?.notes?.map((n) => n.text)).toEqual(['filter replaced']);
    await eventually(() =>
      expect(snaps.latest().byEntity).toEqual({
        'server:1': 'pending',
        'server:2': 'pending',
        'server:3': 'pending',
      }),
    );
  });

  it('US-12.1: success, retry (same key), conflict and failure run end to end, per task', async () => {
    await setup();
    await queueMixed();
    const server = new ScriptedServer()
      .on('PUT', '/tasks/1/status', {
        status: 200,
        body: detail(1, { status: 'Done', rowVersion: 'rv-1b' }),
      })
      .on(
        'PUT',
        '/tasks/1/fake-note',
        { status: 503, body: problem(503) },
        {
          status: 200,
          body: detail(1, {
            status: 'Done',
            rowVersion: 'rv-1c',
            notes: [note(5, 'filter replaced')],
          }),
        },
      )
      .on('PUT', '/tasks/2/fake-note', {
        status: 409,
        body: problem(409, {
          current: detail(2, { rowVersion: 'rv-2z', notes: [note(1, 'server note')] }),
        }),
      })
      .on('PUT', '/tasks/3/status', { status: 400, body: problem(400) });

    bed.connectivity.goOnline();
    await server.run();

    // First pass: T1 status done, T1 note waiting for its retry, T2 in conflict, T3 failed.
    await eventually(async () =>
      expect((await bed.outbox.all()).map((op) => [op.opId, op.status])).toEqual([
        ['op-2', 'pending'],
        ['op-3', 'conflict'],
        ['op-4', 'failed'],
      ]),
    );
    expect(await stored('op-2')).toMatchObject({ attempts: 1 });
    await eventually(() =>
      expect(snaps.latest().byEntity).toEqual({
        'server:1': 'pending',
        'server:2': 'conflict',
        'server:3': 'failed',
      }),
    );

    await advance(1_500); // the note's retry time (2 s base, jitter 0.5)
    await server.run();

    // T1: the note was retried with the SAME key and rebased on the status op's result.
    const noteRequests = server.requestsTo('/tasks/1/fake-note');
    expect(noteRequests.map((r) => r.idempotencyKey)).toEqual(['op-2', 'op-2']);
    expect(noteRequests.map((r) => r.body)).toEqual([
      { text: 'filter replaced', rowVersion: 'rv-1b' },
      { text: 'filter replaced', rowVersion: 'rv-1b' },
    ]);
    expect(server.requestsTo('/tasks/1/status')).toHaveLength(1);
    // T2: conflict, never resent. T3: failed, never resent. Neither affected T1.
    expect(server.requestsTo('/tasks/2/fake-note')).toHaveLength(1);
    expect(server.requestsTo('/tasks/3/status')).toHaveLength(1);

    const conflict = await stored('op-3');
    expect(conflict?.status).toBe('conflict');
    expect(conflict?.conflict?.fields).toEqual([
      { label: 'Note', mine: 'second visit', server: 'server note' },
    ]);
    const failed = await stored('op-4');
    expect(failed?.status).toBe('failed');
    expect(failed?.lastError).toMatchObject({
      status: 400,
      detail: 'detail 400',
      correlationId: 'corr-400',
    });
    expect((await bed.outbox.all()).map((op) => op.opId)).toEqual(['op-3', 'op-4']);

    const cachedT1 = await bed.cache.getTask('server:1');
    expect(cachedT1?.server).toMatchObject({ rowVersion: 'rv-1c' });
    expect(cachedT1?.view).toEqual(cachedT1?.server);

    // The same generic indicators, driven by outbox state only.
    await eventually(() =>
      expect(snaps.latest()).toMatchObject({
        pendingCount: 2,
        byEntity: { 'server:2': 'conflict', 'server:3': 'failed' },
        paused: false,
      }),
    );
    expect(snaps.latest().conflicts.map((c) => c.opId)).toEqual(['op-3']);
    expect(snaps.latest().failed.map((f) => f.opId)).toEqual(['op-4']);

    // Nothing is resent for the conflict or the failure.
    await advance(600_000);
    await server.run();
    expect(server.log).toHaveLength(5);
  });

  it('US-7.6: an IdMapping from a handler rewrites the entityRef of later ops of that entity', async () => {
    await setup([]);
    await bed.outbox.add(
      makeOp('op-t1', 'temp:tmp-1', {
        type: 'fakeNote',
        payload: { text: 'first', rowVersion: '' },
      }),
    );
    await bed.outbox.add(
      makeOp('op-t2', 'temp:tmp-1', {
        type: 'fakeNote',
        dependsOn: 'op-t1',
        payload: { text: 'second', rowVersion: '' },
      }),
    );
    await bed.sync.start(bed.userId);

    // The temp entity is created on the server: FakeNoteHandler.onSuccess returns the mapping.
    (await nextRequest(bed, 'PUT', '/tasks/tmp-1/fake-note')).respond(
      200,
      detail(55, { rowVersion: 'rv-55' }),
    );

    const next = await nextRequest(bed, 'PUT', '/tasks/55/fake-note'); // the URL uses the new id
    expect(await stored('op-t2')).toMatchObject({
      entityRef: { kind: 'server', id: 55 },
      entityKey: 'server:55',
    });
    expect(next.request.request.headers.get('Idempotency-Key')).toBe('op-t2');
    expect(next.request.request.body).toEqual({ text: 'second', rowVersion: 'rv-55' });
    next.respond(200, detail(55, { rowVersion: 'rv-55b' }));

    await eventually(async () => expect(await bed.outbox.all()).toEqual([]));
    await eventually(async () =>
      expect((await bed.cache.getTask('server:55'))?.server).toMatchObject({
        rowVersion: 'rv-55b',
      }),
    );
  });
});
