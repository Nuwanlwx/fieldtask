import { createFeature, createReducer, createSelector, on } from '@ngrx/store';
import type { EntityIndicator } from '../../../core/offline/entity-indicator';
import { ConnectivityActions, SwActions, SyncEngineActions } from './sync.actions';
import { initialSyncState } from './sync.state';

export const syncFeature = createFeature({
  name: 'sync',
  reducer: createReducer(
    initialSyncState,

    on(ConnectivityActions.onlineChanged, (state, { online }) => ({ ...state, online })),

    // The engine already applies the entity-indicator precedence in `byEntity`.
    on(SyncEngineActions.snapshotChanged, (state, { snapshot }) => ({
      ...state,
      pendingCount: snapshot.pendingCount,
      paused: snapshot.paused,
      conflicts: snapshot.conflicts,
      failed: snapshot.failed,
      byEntity: snapshot.byEntity,
      stillTrying: snapshot.stillTrying,
    })),

    // Logout (US-11.5): the queue is gone, but the device is still as online and as up to date as before.
    on(SyncEngineActions.reset, (state) => ({
      ...initialSyncState,
      online: state.online,
      updateAvailable: state.updateAvailable,
    })),

    on(SwActions.updateAvailable, (state) => ({ ...state, updateAvailable: true })),
  ),
  extraSelectors: ({ selectOnline }) => ({
    // Offline: the lists on screen come from the cache (US-2.3, US-14.1).
    selectShowCachedBanner: createSelector(selectOnline, (online) => !online),
  }),
});

/** Indicator of one entity key ('server:12'), or null when it has no queued op (US-10.1, 10.2). */
export const selectIndicatorFor = (entityKey: string) =>
  createSelector(
    syncFeature.selectByEntity,
    (byEntity): EntityIndicator | null => byEntity[entityKey] ?? null,
  );
