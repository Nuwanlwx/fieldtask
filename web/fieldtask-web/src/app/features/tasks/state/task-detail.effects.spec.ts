import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { provideMockActions } from '@ngrx/effects/testing';
import { Action } from '@ngrx/store';
import { provideMockStore } from '@ngrx/store/testing';
import { Observable, Subject, of, throwError } from 'rxjs';
import { AuthService } from '../../../core/auth/auth.service';
import { StorageFullError } from '../../../core/offline/db/offline-db.models';
import { TaskDetailDto } from '../../../core/models/task.models';
import { NotificationService } from '../../../core/notifications/notification.service';
import {
  InMemoryOfflineCache,
  InMemoryOutbox,
} from '../../../core/offline/in-memory-offline-store';
import { OFFLINE_CACHE } from '../../../core/offline/offline-cache';
import { OFFLINE_ENABLED } from '../../../core/offline/offline.config';
import { OUTBOX } from '../../../core/offline/outbox';
import { SyncService } from '../../../core/offline/sync.service';
import { makeOp, makeTask } from '../../../core/offline/testing/offline-fixtures';
import { TaskApiService } from '../../../core/task-api.service';
import { initialSyncState } from '../../sync/state/sync.state';
import { TaskDetailApiActions, TaskDetailPageActions } from './task-detail.actions';
import { TaskDetailEffects } from './task-detail.effects';
import { initialTaskDetailState } from './task-detail.state';

const detail = (overrides: Partial<TaskDetailDto> = {}): TaskDetailDto => ({
  ...makeTask(12),
  notes: [],
  ...overrides,
});
const flush = () => new Promise((resolve) => setTimeout(resolve));
const networkError = () => new HttpErrorResponse({ status: 0 });

interface Options {
  enabled?: boolean;
  online?: boolean;
  role?: string;
  task?: TaskDetailDto | null;
  getTask?: Observable<TaskDetailDto>;
  enqueue?: (...args: unknown[]) => Promise<unknown>;
}

function setup(options: Options = {}) {
  const actions$ = new Subject<Action>();
  const outbox = new InMemoryOutbox();
  const cache = new InMemoryOfflineCache({ now: () => 1 }, outbox);
  const api = { getTask: vi.fn(() => options.getTask ?? of(detail())) };
  const sync = {
    enqueue: vi.fn<(...args: unknown[]) => Promise<unknown>>(
      options.enqueue ?? (async () => undefined),
    ),
  };
  const notifications = { show: vi.fn() };
  const task = options.task === undefined ? detail() : options.task;
  TestBed.configureTestingModule({
    providers: [
      TaskDetailEffects,
      provideMockActions(() => actions$),
      provideMockStore({
        initialState: {
          taskDetail: { ...initialTaskDetailState, id: 12, task },
          sync: { ...initialSyncState, online: options.online ?? true },
        },
      }),
      { provide: TaskApiService, useValue: api },
      { provide: Router, useValue: { navigate: vi.fn() } },
      { provide: OFFLINE_ENABLED, useValue: options.enabled ?? true },
      { provide: OFFLINE_CACHE, useValue: cache },
      { provide: OUTBOX, useValue: outbox },
      { provide: SyncService, useValue: sync },
      { provide: NotificationService, useValue: notifications },
      { provide: AuthService, useValue: { role: () => options.role ?? 'Technician' } },
    ],
  });
  const effects = TestBed.inject(TaskDetailEffects);
  const collect = (source$: Observable<unknown>) => {
    const seen: unknown[] = [];
    source$.subscribe((v) => seen.push(v));
    return seen;
  };
  return { actions$, outbox, cache, api, sync, notifications, effects, collect };
}

describe('TaskDetailEffects.loadTask$ (cache-then-network)', () => {
  it('emits the cached task first, then the network task, and writes it back (US-2.2)', async () => {
    const network = new Subject<TaskDetailDto>();
    const t = setup({ getTask: network });
    await t.cache.putServerTask(makeTask(12, { title: 'Old' }), { assigned: true });
    const seen = t.collect(t.effects.loadTask$);

    t.actions$.next(TaskDetailPageActions.opened({ id: 12 }));
    await flush();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      type: TaskDetailApiActions.taskLoadedFromCache.type,
      task: { id: 12, title: 'Old', notes: [] },
    });

    const fresh = detail({ title: 'Fresh', notes: [{ id: 1, text: 'n', createdAt: 'now' }] });
    network.next(fresh);
    await flush();
    expect(seen[1]).toEqual(TaskDetailApiActions.taskLoadedSuccess({ task: fresh }));
    const row = await t.cache.getTask('server:12');
    expect(row?.detailCached).toBe(1);
    expect(row?.server.notes).toHaveLength(1);
  });

  it('with no cached copy only the network result is emitted, and it is cached for offline', async () => {
    const t = setup();
    const seen = t.collect(t.effects.loadTask$);
    t.actions$.next(TaskDetailPageActions.opened({ id: 12 }));
    await flush();
    expect(seen).toEqual([TaskDetailApiActions.taskLoadedSuccess({ task: detail() })]);
    expect((await t.cache.getTask('server:12'))?.detailCached).toBe(1);
  });

  it('overlays the pending status when the task has queued ops', async () => {
    const t = setup({ getTask: of(detail({ status: 'Assigned', rowVersion: 'rv-new' })) });
    await t.cache.putServerTask(makeTask(12), { assigned: true });
    await t.cache.setView('server:12', makeTask(12, { status: 'Done' }));
    await t.outbox.add(makeOp('op1', 'server:12'));
    const seen = t.collect(t.effects.loadTask$);

    t.actions$.next(TaskDetailPageActions.opened({ id: 12 }));
    await flush();
    const success = seen.at(-1) as ReturnType<typeof TaskDetailApiActions.taskLoadedSuccess>;
    expect(success.task).toMatchObject({ status: 'Done', rowVersion: 'rv-new' });
  });

  it('offline with a cached copy keeps it on screen without an error', async () => {
    const t = setup({ getTask: throwError(networkError) });
    await t.cache.putServerTask(makeTask(12), { assigned: true });
    const seen = t.collect(t.effects.loadTask$);
    t.actions$.next(TaskDetailPageActions.opened({ id: 12 }));
    await flush();
    expect(seen.map((a) => (a as Action).type)).toEqual([
      TaskDetailApiActions.taskLoadedFromCache.type,
    ]);
  });

  it('offline and not cached gives notAvailableOffline, not an error (US-2.4)', async () => {
    const t = setup({ getTask: throwError(networkError) });
    const seen = t.collect(t.effects.loadTask$);
    t.actions$.next(TaskDetailPageActions.opened({ id: 12 }));
    await flush();
    expect(seen).toEqual([TaskDetailApiActions.taskNotAvailableOffline()]);
  });

  it('a 404 is a normal failure with the ProblemDetails detail', async () => {
    const t = setup({
      getTask: throwError(() => new HttpErrorResponse({ status: 404, error: { detail: 'Gone' } })),
    });
    const seen = t.collect(t.effects.loadTask$);
    t.actions$.next(TaskDetailPageActions.opened({ id: 12 }));
    await flush();
    expect(seen).toEqual([TaskDetailApiActions.taskLoadedFailure({ error: 'Gone' })]);
  });

  it('flag off: network only, the cache is never touched', async () => {
    const t = setup({ enabled: false, getTask: throwError(networkError) });
    const get = vi.spyOn(t.cache, 'getTask');
    const seen = t.collect(t.effects.loadTask$);
    t.actions$.next(TaskDetailPageActions.opened({ id: 12 }));
    await flush();
    expect(get).not.toHaveBeenCalled();
    expect(seen).toEqual([
      TaskDetailApiActions.taskLoadedFailure({ error: 'Failed to load task.' }),
    ]);
  });
});

describe('TaskDetailEffects.changeStatus$', () => {
  it('enqueues changeStatus with the cached view rowVersion, then reports the optimistic task', async () => {
    const t = setup();
    await t.cache.putServerTask(makeTask(12, { rowVersion: 'rv-view' }), { assigned: true });
    t.sync.enqueue.mockImplementation(async () => {
      // What the engine does on enqueue: write the optimistic view.
      await t.cache.setView('server:12', makeTask(12, { status: 'Done', rowVersion: 'rv-view' }));
    });
    const seen = t.collect(t.effects.changeStatus$);

    t.actions$.next(TaskDetailPageActions.statusChangeRequested({ status: 'Done' }));
    await flush();
    expect(t.sync.enqueue).toHaveBeenCalledWith(
      'changeStatus',
      { kind: 'server', id: 12 },
      { status: 'Done', rowVersion: 'rv-view' },
    );
    expect(seen).toEqual([
      TaskDetailApiActions.statusChangeQueued({ task: detail({ status: 'Done' }) }),
    ]);
  });

  it('a second change uses the view rowVersion, not the one on screen (chained ops)', async () => {
    const t = setup({ task: detail({ rowVersion: 'rv-screen' }) });
    await t.cache.putServerTask(makeTask(12, { rowVersion: 'rv-base' }), { assigned: true });
    const seen = t.collect(t.effects.changeStatus$);
    t.actions$.next(TaskDetailPageActions.statusChangeRequested({ status: 'Done' }));
    await flush();
    expect(t.sync.enqueue.mock.calls[0][2]).toEqual({ status: 'Done', rowVersion: 'rv-base' });
    expect(seen).toHaveLength(1);
  });

  it('with the H1 stub (enqueue throws) it reports a failure and notifies, never crashes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup({
      enqueue: () => {
        throw new Error('Not implemented (H1)');
      },
    });
    const seen = t.collect(t.effects.changeStatus$);
    t.actions$.next(TaskDetailPageActions.statusChangeRequested({ status: 'Done' }));
    await flush();
    expect(seen).toEqual([
      TaskDetailApiActions.statusChangeFailure({
        error: 'Could not queue the change. It was not saved.',
      }),
    ]);
    expect(t.notifications.show).toHaveBeenCalledWith(
      'Could not queue the change. It was not saved.',
    );
    // The effect stays alive for the next click.
    t.actions$.next(TaskDetailPageActions.statusChangeRequested({ status: 'Assigned' }));
    await flush();
    expect(seen).toHaveLength(2);
  });

  it('storage full says the change was not saved', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup({ enqueue: () => Promise.reject(new StorageFullError()) });
    const seen = t.collect(t.effects.changeStatus$);
    t.actions$.next(TaskDetailPageActions.statusChangeRequested({ status: 'Done' }));
    await flush();
    expect(seen).toEqual([
      TaskDetailApiActions.statusChangeFailure({
        error: 'Offline storage is full. The change was not saved.',
      }),
    ]);
  });

  it('managers cannot queue while offline (Q14); online they can', async () => {
    const offline = setup({ role: 'Manager', online: false });
    const seen = offline.collect(offline.effects.changeStatus$);
    offline.actions$.next(TaskDetailPageActions.statusChangeRequested({ status: 'Done' }));
    await flush();
    expect(offline.sync.enqueue).not.toHaveBeenCalled();
    expect(seen).toEqual([
      TaskDetailApiActions.statusChangeFailure({
        error: 'Managers can only change the status while online.',
      }),
    ]);

    TestBed.resetTestingModule();
    const online = setup({ role: 'Manager', online: true });
    const seenOnline = online.collect(online.effects.changeStatus$);
    online.actions$.next(TaskDetailPageActions.statusChangeRequested({ status: 'Done' }));
    await flush();
    expect(online.sync.enqueue).toHaveBeenCalledTimes(1);
    expect(seenOnline).toHaveLength(1);
  });

  it('technicians can queue while offline', async () => {
    const t = setup({ online: false });
    t.collect(t.effects.changeStatus$);
    t.actions$.next(TaskDetailPageActions.statusChangeRequested({ status: 'Done' }));
    await flush();
    expect(t.sync.enqueue).toHaveBeenCalledTimes(1);
  });

  it('flag off: nothing is enqueued', async () => {
    const t = setup({ enabled: false });
    const seen = t.collect(t.effects.changeStatus$);
    t.actions$.next(TaskDetailPageActions.statusChangeRequested({ status: 'Done' }));
    await flush();
    expect(t.sync.enqueue).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: TaskDetailApiActions.statusChangeFailure.type });
  });

  it('does nothing when no task is loaded', async () => {
    const t = setup({ task: null });
    const seen = t.collect(t.effects.changeStatus$);
    t.actions$.next(TaskDetailPageActions.statusChangeRequested({ status: 'Done' }));
    await flush();
    expect(seen).toEqual([]);
    expect(t.sync.enqueue).not.toHaveBeenCalled();
  });
});
