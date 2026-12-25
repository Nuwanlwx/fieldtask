import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { Action } from '@ngrx/store';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { Observable, Subject, of, throwError } from 'rxjs';
import { AuthService } from '../../../core/auth/auth.service';
import { CLOCK } from '../../../core/clock';
import { PagedResult } from '../../../core/models/paged-result';
import { TaskListItemDto } from '../../../core/models/task.models';
import {
  InMemoryOfflineCache,
  InMemoryOutbox,
} from '../../../core/offline/in-memory-offline-store';
import { OFFLINE_CACHE } from '../../../core/offline/offline-cache';
import { OFFLINE_ENABLED } from '../../../core/offline/offline.config';
import { OUTBOX } from '../../../core/offline/outbox';
import { makeOp, makeTask } from '../../../core/offline/testing/offline-fixtures';
import { TaskApiService } from '../../../core/task-api.service';
import { ConnectivityActions } from '../../sync/state/sync.actions';
import { initialSyncState } from '../../sync/state/sync.state';
import { TasksApiActions, TasksPageActions } from './tasks.actions';
import { TasksEffects } from './tasks.effects';
import { initialTasksState } from './tasks.state';

const page = (items: TaskListItemDto[]): PagedResult<TaskListItemDto> => ({
  items,
  total: items.length,
  page: 1,
  pageSize: 10,
});
const flush = () => new Promise((resolve) => setTimeout(resolve));
const networkError = () => new HttpErrorResponse({ status: 0 });

interface Options {
  enabled?: boolean;
  online?: boolean;
  technicianId?: number | null;
  getTasks?: Observable<PagedResult<TaskListItemDto>>;
  all?: Observable<TaskListItemDto[]>;
}

function setup(options: Options = {}) {
  const actions$ = new Subject<Action>();
  const outbox = new InMemoryOutbox();
  const cache = new InMemoryOfflineCache({ now: () => 1 }, outbox);
  const api = {
    getTasks: vi.fn(() => options.getTasks ?? of(page([]))),
    getAllTasksForTechnician: vi.fn(() => options.all ?? of([])),
  };
  TestBed.configureTestingModule({
    providers: [
      TasksEffects,
      provideMockActions(() => actions$),
      provideMockStore({
        initialState: {
          tasks: initialTasksState,
          sync: { ...initialSyncState, online: options.online ?? true },
        },
      }),
      { provide: TaskApiService, useValue: api },
      { provide: OFFLINE_ENABLED, useValue: options.enabled ?? true },
      { provide: OFFLINE_CACHE, useValue: cache },
      { provide: OUTBOX, useValue: outbox },
      { provide: CLOCK, useValue: { now: () => 1 } },
      {
        provide: AuthService,
        useValue: {
          technicianId: () => (options.technicianId === undefined ? 7 : options.technicianId),
        },
      },
    ],
  });
  const effects = TestBed.inject(TasksEffects);
  const collect = (source$: Observable<unknown>) => {
    const seen: unknown[] = [];
    source$.subscribe((v) => seen.push(v));
    return seen;
  };
  return { actions$, outbox, cache, api, effects, collect };
}

describe('TasksEffects.loadTasks$', () => {
  it('emits the cached rows first, then the network result (cache-then-network, US-2.3)', async () => {
    const network = new Subject<PagedResult<TaskListItemDto>>();
    const t = setup({ getTasks: network });
    await t.cache.putServerTask(makeTask(1), { assigned: true });
    const seen = t.collect(t.effects.loadTasks$);

    t.actions$.next(TasksPageActions.opened());
    await flush();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: TasksApiActions.tasksLoadedFromCache.type });

    network.next(page([makeTask(1), makeTask(2)]));
    await flush();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ type: TasksApiActions.tasksLoadedSuccess.type });
  });

  it('applies status/search filters and paging to the cached rows in memory', async () => {
    const network = new Subject<PagedResult<TaskListItemDto>>();
    const t = setup({ getTasks: network });
    await t.cache.putServerTask(makeTask(1, { status: 'Done' }), { assigned: true });
    await t.cache.putServerTask(makeTask(2, { status: 'Assigned' }), { assigned: true });
    await t.cache.putServerTask(makeTask(3, { status: 'Assigned', title: 'Fan' }), {
      assigned: true,
    });
    const store = TestBed.inject(MockStore);
    store.setState({
      tasks: { ...initialTasksState, status: 'Assigned', search: 'task', pageSize: 5 },
      sync: initialSyncState,
    });
    const seen = t.collect(t.effects.loadTasks$);
    t.actions$.next(TasksPageActions.filtersChanged({ status: 'Assigned', search: 'task' }));
    await flush();
    const action = seen[0] as ReturnType<typeof TasksApiActions.tasksLoadedFromCache>;
    expect(action.result.items.map((i) => i.id)).toEqual([2]);
    expect(action.result.total).toBe(1);
  });

  it('shows no cache action when the cache is empty; the spinner waits for the network', async () => {
    const network = new Subject<PagedResult<TaskListItemDto>>();
    const t = setup({ getTasks: network });
    const seen = t.collect(t.effects.loadTasks$);
    t.actions$.next(TasksPageActions.opened());
    await flush();
    expect(seen).toEqual([]);
  });

  it('overlays the pending view for keys with ops on the network result', async () => {
    const t = setup({
      getTasks: of(
        page([makeTask(1, { status: 'Assigned' }), makeTask(2, { status: 'Assigned' })]),
      ),
    });
    await t.cache.putServerTask(makeTask(1), { assigned: true });
    await t.cache.setView('server:1', makeTask(1, { status: 'Done' }));
    await t.outbox.add(makeOp('op1', 'server:1'));
    const seen = t.collect(t.effects.loadTasks$);

    t.actions$.next(TasksPageActions.opened());
    await flush();
    const success = seen.at(-1) as ReturnType<typeof TasksApiActions.tasksLoadedSuccess>;
    expect(success.type).toBe(TasksApiActions.tasksLoadedSuccess.type);
    expect(success.result.items.map((i) => [i.id, i.status])).toEqual([
      [1, 'Done'],
      [2, 'Assigned'],
    ]);
  });

  it('status-0 failure keeps cached rows and raises no error (US-2.5 counterpart)', async () => {
    const t = setup({ getTasks: throwError(networkError) });
    await t.cache.putServerTask(makeTask(1), { assigned: true });
    const seen = t.collect(t.effects.loadTasks$);

    t.actions$.next(TasksPageActions.opened());
    await flush();
    expect(seen.map((a) => (a as Action).type)).toEqual([
      TasksApiActions.tasksLoadedFromCache.type,
    ]);
  });

  it('status-0 failure with an empty cache gives the explicit offline empty state', async () => {
    const t = setup({ getTasks: throwError(networkError) });
    const seen = t.collect(t.effects.loadTasks$);
    t.actions$.next(TasksPageActions.opened());
    await flush();
    expect(seen).toEqual([TasksApiActions.tasksUnavailableOffline()]);
  });

  it('a non-network failure is a normal error with the ProblemDetails detail', async () => {
    const t = setup({
      getTasks: throwError(
        () => new HttpErrorResponse({ status: 500, error: { detail: 'Server broke' } }),
      ),
    });
    const seen = t.collect(t.effects.loadTasks$);
    t.actions$.next(TasksPageActions.opened());
    await flush();
    expect(seen).toEqual([TasksApiActions.tasksLoadedFailure({ error: 'Server broke' })]);
  });

  it('offline flag off: network only, never touches the cache, status 0 is a plain failure', async () => {
    const t = setup({ enabled: false, getTasks: throwError(networkError) });
    const listAssigned = vi.spyOn(t.cache, 'listAssigned');
    const seen = t.collect(t.effects.loadTasks$);
    t.actions$.next(TasksPageActions.opened());
    await flush();
    expect(listAssigned).not.toHaveBeenCalled();
    expect(seen).toEqual([TasksApiActions.tasksLoadedFailure({ error: 'Failed to load tasks.' })]);
  });
});

describe('TasksEffects.assignedRefresh$', () => {
  it('fetches every page and replaces the cache, keeping keys that have ops (US-2.6, 2.7)', async () => {
    const items = [makeTask(1), makeTask(2)];
    const t = setup({ all: of(items) });
    await t.outbox.add(makeOp('op1', 'server:9'));
    await t.outbox.add(makeOp('op2', 'server:1'));
    const replace = vi.spyOn(t.cache, 'replaceAssigned');
    const seen = t.collect(t.effects.assignedRefresh$);

    t.actions$.next(TasksPageActions.opened());
    await flush();
    expect(t.api.getAllTasksForTechnician).toHaveBeenCalledWith(7);
    expect(replace).toHaveBeenCalledWith(items, new Set(['server:9', 'server:1']));
    expect(seen).toEqual([TasksApiActions.assignedRefreshed({ count: 2 })]);
    expect((await t.cache.listAssigned()).map((v) => v.id).sort()).toEqual([1, 2]);
  });

  it('refreshes again when the device comes back online', async () => {
    const t = setup();
    const seen = t.collect(t.effects.assignedRefresh$);
    t.actions$.next(ConnectivityActions.onlineChanged({ online: false }));
    t.actions$.next(ConnectivityActions.onlineChanged({ online: true }));
    await flush();
    expect(t.api.getAllTasksForTechnician).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
  });

  it('does nothing while offline, for managers (no technician), or with the flag off', async () => {
    for (const options of [
      { online: false },
      { technicianId: null },
      { enabled: false },
    ] satisfies Options[]) {
      TestBed.resetTestingModule();
      const t = setup(options);
      const seen = t.collect(t.effects.assignedRefresh$);
      t.actions$.next(TasksPageActions.opened());
      await flush();
      expect(t.api.getAllTasksForTechnician).not.toHaveBeenCalled();
      expect(seen).toEqual([]);
    }
  });

  it('a failing refresh leaves the cache alone and reports a failure action', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup({ all: throwError(networkError) });
    await t.cache.putServerTask(makeTask(1), { assigned: true });
    const seen = t.collect(t.effects.assignedRefresh$);
    t.actions$.next(TasksPageActions.opened());
    await flush();
    expect(seen).toEqual([TasksApiActions.assignedRefreshFailed()]);
    expect(await t.cache.listAssigned()).toHaveLength(1);
  });
});
