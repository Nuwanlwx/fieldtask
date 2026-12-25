import type { OutboxSnapshot } from '../../../core/offline/sync.service';
import { ConnectivityActions, SwActions, SyncEngineActions } from './sync.actions';
import { selectIndicatorFor, syncFeature } from './sync.reducer';
import { initialSyncState, type SyncState } from './sync.state';

const reducer = syncFeature.reducer;
const root = (sync: SyncState) => ({ sync });

const snapshot: OutboxSnapshot = {
  pendingCount: 3,
  conflicts: [{ entityKey: 'server:1', opId: 'op-1', fields: [] }],
  failed: [
    {
      entityKey: 'server:2',
      opId: 'op-2',
      type: 'changeStatus',
      status: 403,
      detail: 'Not allowed',
      correlationId: 'c-1',
    },
  ],
  byEntity: { 'server:1': 'conflict', 'server:2': 'failed', 'server:3': 'pending' },
  paused: true,
  stillTrying: true,
};

describe('sync reducer', () => {
  it('has the US-11.1 initial state', () => {
    const state = reducer(undefined, { type: '@@init' });
    expect(state).toEqual(initialSyncState);
    expect(state).toEqual(
      expect.objectContaining({ online: true, pendingCount: 0, conflicts: [], paused: false }),
    );
    expect(state.updateAvailable).toBe(false);
  });

  it('onlineChanged updates online (US-11.2)', () => {
    const off = reducer(initialSyncState, ConnectivityActions.onlineChanged({ online: false }));
    expect(off.online).toBe(false);
    expect(reducer(off, ConnectivityActions.onlineChanged({ online: true })).online).toBe(true);
  });

  it('snapshotChanged copies the engine snapshot (US-11.3, 11.4)', () => {
    const state = reducer(initialSyncState, SyncEngineActions.snapshotChanged({ snapshot }));
    expect(state).toEqual({ ...initialSyncState, ...snapshot });
  });

  it('snapshotChanged keeps online and updateAvailable', () => {
    const before = { ...initialSyncState, online: false, updateAvailable: true };
    const state = reducer(before, SyncEngineActions.snapshotChanged({ snapshot }));
    expect(state.online).toBe(false);
    expect(state.updateAvailable).toBe(true);
  });

  it('an empty snapshot clears conflicts, failures and pause', () => {
    const busy = reducer(initialSyncState, SyncEngineActions.snapshotChanged({ snapshot }));
    const empty: OutboxSnapshot = {
      pendingCount: 0,
      conflicts: [],
      failed: [],
      byEntity: {},
      paused: false,
      stillTrying: false,
    };
    expect(reducer(busy, SyncEngineActions.snapshotChanged({ snapshot: empty }))).toEqual(
      initialSyncState,
    );
  });

  it('reset clears the queue state but keeps online and updateAvailable (US-11.5)', () => {
    const busy = {
      ...reducer(initialSyncState, SyncEngineActions.snapshotChanged({ snapshot })),
      online: false,
      updateAvailable: true,
    };
    expect(reducer(busy, SyncEngineActions.reset())).toEqual({
      ...initialSyncState,
      online: false,
      updateAvailable: true,
    });
  });

  it('updateAvailable sets the flag', () => {
    expect(reducer(initialSyncState, SwActions.updateAvailable()).updateAvailable).toBe(true);
  });
});

describe('sync selectors', () => {
  const busy = reducer(initialSyncState, SyncEngineActions.snapshotChanged({ snapshot }));

  it('selectIndicatorFor returns the entity indicator or null', () => {
    expect(selectIndicatorFor('server:1')(root(busy))).toBe('conflict');
    expect(selectIndicatorFor('server:2')(root(busy))).toBe('failed');
    expect(selectIndicatorFor('server:3')(root(busy))).toBe('pending');
    expect(selectIndicatorFor('server:99')(root(busy))).toBeNull();
  });

  it('selectShowCachedBanner is true only while offline', () => {
    expect(syncFeature.selectShowCachedBanner(root(initialSyncState))).toBe(false);
    expect(syncFeature.selectShowCachedBanner(root({ ...initialSyncState, online: false }))).toBe(
      true,
    );
  });

  it('generated selectors expose paused, pendingCount and conflicts', () => {
    expect(syncFeature.selectPaused(root(busy))).toBe(true);
    expect(syncFeature.selectPendingCount(root(busy))).toBe(3);
    expect(syncFeature.selectConflicts(root(busy))).toHaveLength(1);
  });
});
