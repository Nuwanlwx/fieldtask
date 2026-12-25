import { TestBed } from '@angular/core/testing';
import { DOCUMENT } from '@angular/common';
import { provideMockActions } from '@ngrx/effects/testing';
import { Action } from '@ngrx/store';
import { BehaviorSubject, Observable, Subject, throwError } from 'rxjs';
import { NotificationService } from '../../../core/notifications/notification.service';
import { CONNECTIVITY } from '../../../core/offline/connectivity';
import { FakeConnectivity } from '../../../core/offline/testing/fake-connectivity';
import { SyncService, type OutboxSnapshot } from '../../../core/offline/sync.service';
import { ConnectivityActions, SyncEngineActions, SyncPageActions } from './sync.actions';
import { SyncEffects } from './sync.effects';

const snapshot: OutboxSnapshot = {
  pendingCount: 1,
  conflicts: [],
  failed: [],
  byEntity: { 'server:1': 'pending' },
  paused: false,
  stillTrying: false,
};

function setup(options: { snapshot$?: Observable<OutboxSnapshot> } = {}) {
  const actions$ = new Subject<Action>();
  const connectivity = new FakeConnectivity();
  const snapshots = new BehaviorSubject<OutboxSnapshot>(snapshot);
  const sync = {
    snapshot$: options.snapshot$ ?? snapshots.asObservable(),
    resolveConflict: vi.fn(async () => undefined),
    retryFailed: vi.fn(async () => undefined),
    discardFailed: vi.fn(async () => undefined),
  };
  const notifications = { show: vi.fn() };
  const reload = vi.fn();
  TestBed.configureTestingModule({
    providers: [
      SyncEffects,
      provideMockActions(() => actions$),
      { provide: SyncService, useValue: sync },
      { provide: CONNECTIVITY, useValue: connectivity },
      { provide: NotificationService, useValue: notifications },
      { provide: DOCUMENT, useValue: { defaultView: { location: { reload } } } },
    ],
  });
  const effects = TestBed.inject(SyncEffects);
  const collect = (source$: Observable<unknown>) => {
    const seen: unknown[] = [];
    source$.subscribe((v) => seen.push(v));
    return seen;
  };
  return { actions$, connectivity, snapshots, sync, notifications, reload, effects, collect };
}

const flush = () => new Promise((resolve) => setTimeout(resolve));

describe('SyncEffects', () => {
  afterEach(() => vi.restoreAllMocks());

  it('maps online$ to onlineChanged, starting with the current value (US-11.2)', () => {
    const t = setup();
    const seen = t.collect(t.effects.onlineChanged$);
    t.connectivity.goOffline();
    t.connectivity.goOnline();
    expect(seen).toEqual([
      ConnectivityActions.onlineChanged({ online: true }),
      ConnectivityActions.onlineChanged({ online: false }),
      ConnectivityActions.onlineChanged({ online: true }),
    ]);
  });

  it('maps snapshot$ to snapshotChanged (US-11.3, 11.4)', () => {
    const t = setup();
    const seen = t.collect(t.effects.snapshotChanged$);
    const paused = { ...snapshot, paused: true };
    t.snapshots.next(paused);
    expect(seen).toEqual([
      SyncEngineActions.snapshotChanged({ snapshot }),
      SyncEngineActions.snapshotChanged({ snapshot: paused }),
    ]);
  });

  it('a failing snapshot$ (the H1 stub) is logged and ends the stream without throwing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup({ snapshot$: throwError(() => new Error('Not implemented (H1)')) });
    let completed = false;
    let failed = false;
    t.effects.snapshotChanged$.subscribe({
      complete: () => (completed = true),
      error: () => (failed = true),
    });
    expect(completed).toBe(true);
    expect(failed).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'keepMine$',
      SyncPageActions.keepMineRequested({ opId: 'op-1' }),
      'resolveConflict',
      ['op-1', 'keepMine'],
    ],
    [
      'discardMine$',
      SyncPageActions.discardMineRequested({ opId: 'op-1' }),
      'resolveConflict',
      ['op-1', 'discardMine'],
    ],
    [
      'retryFailed$',
      SyncPageActions.retryFailedRequested({ opId: 'op-1' }),
      'retryFailed',
      ['op-1'],
    ],
    [
      'discardFailed$',
      SyncPageActions.discardFailedRequested({ opId: 'op-1' }),
      'discardFailed',
      ['op-1'],
    ],
  ] as const)('%s calls the service through its public API', async (name, action, method, args) => {
    const t = setup();
    t.collect(t.effects[name]);
    t.actions$.next(action);
    await flush();
    expect(t.sync[method]).toHaveBeenCalledWith(...args);
    expect(t.notifications.show).not.toHaveBeenCalled();
  });

  it.each([
    ['keepMine$', SyncPageActions.keepMineRequested({ opId: 'op-1' }), 'resolveConflict'],
    ['discardMine$', SyncPageActions.discardMineRequested({ opId: 'op-1' }), 'resolveConflict'],
    ['retryFailed$', SyncPageActions.retryFailedRequested({ opId: 'op-1' }), 'retryFailed'],
    ['discardFailed$', SyncPageActions.discardFailedRequested({ opId: 'op-1' }), 'discardFailed'],
  ] as const)('%s notifies on failure and keeps working', async (name, action, method) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup();
    t.sync[method].mockRejectedValueOnce(new Error('boom'));
    t.collect(t.effects[name]);

    t.actions$.next(action);
    await flush();
    expect(t.notifications.show).toHaveBeenCalledTimes(1);

    t.actions$.next(action);
    await flush();
    expect(t.sync[method]).toHaveBeenCalledTimes(2);
  });

  it('a synchronous throw (the H1 stub) is also a notification', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup();
    t.sync.retryFailed.mockImplementation(() => {
      throw new Error('Not implemented (H1)');
    });
    t.collect(t.effects.retryFailed$);
    t.actions$.next(SyncPageActions.retryFailedRequested({ opId: 'op-1' }));
    await flush();
    expect(t.notifications.show).toHaveBeenCalledTimes(1);
  });

  it('runs service calls one at a time, in order (concatMap)', async () => {
    const t = setup();
    const order: string[] = [];
    let releaseFirst!: () => void;
    t.sync.retryFailed.mockImplementation(((id: string) => {
      order.push(`start:${id}`);
      return new Promise<void>((resolve) => {
        if (id === 'a') releaseFirst = () => (order.push('end:a'), resolve());
        else {
          order.push('end:b');
          resolve();
        }
      });
    }) as never);
    t.collect(t.effects.retryFailed$);
    t.actions$.next(SyncPageActions.retryFailedRequested({ opId: 'a' }));
    t.actions$.next(SyncPageActions.retryFailedRequested({ opId: 'b' }));
    await flush();
    expect(order).toEqual(['start:a']);
    releaseFirst();
    await flush();
    expect(order).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });

  it('reloadAppRequested reloads the page', () => {
    const t = setup();
    t.collect(t.effects.reloadApp$);
    t.actions$.next(SyncPageActions.reloadAppRequested());
    expect(t.reload).toHaveBeenCalledTimes(1);
  });
});
