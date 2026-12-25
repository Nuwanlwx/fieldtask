import { provideHttpClient } from '@angular/common/http';
import { ApplicationInitStatus } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideEffects } from '@ngrx/effects';
import { Store, provideState, provideStore } from '@ngrx/store';
import { SyncEffects } from '../../features/sync/state/sync.effects';
import { syncFeature } from '../../features/sync/state/sync.reducer';
import { CONNECTIVITY } from './connectivity';
import { ConnectivityService } from './connectivity.service';
import { InMemoryOfflineCache, InMemoryOutbox } from './in-memory-offline-store';
import { DexieOfflineCache, OFFLINE_CACHE } from './offline-cache';
import { OFFLINE_ENABLED } from './offline.config';
import { OFFLINE_OP_HANDLERS } from './ops/offline-op-handler';
import { StatusChangeHandler } from './ops/status-change.handler';
import { DexieOutbox, OUTBOX } from './outbox';
import { PlaceholderSyncLock } from './placeholder-sync-lock';
import { provideOffline } from './provide-offline';
import { SYNC_LOCK } from './sync-lock';

function configure(enabled: boolean) {
  TestBed.configureTestingModule({
    providers: [
      { provide: OFFLINE_ENABLED, useValue: enabled },
      provideRouter([]),
      provideHttpClient(),
      provideStore(),
      provideState(syncFeature),
      provideEffects(SyncEffects),
      provideOffline(),
    ],
  });
}

describe('provideOffline (with the H1 SyncService stub)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('flag off: in-memory repositories, nothing opens IndexedDB (US-1.2)', async () => {
    const open = vi.spyOn(indexedDB, 'open');
    configure(false);
    await TestBed.inject(ApplicationInitStatus).donePromise;

    expect(TestBed.inject(OUTBOX)).toBeInstanceOf(InMemoryOutbox);
    expect(TestBed.inject(OFFLINE_CACHE)).toBeInstanceOf(InMemoryOfflineCache);
    expect(open).not.toHaveBeenCalled();
  });

  it('flag on: Dexie repositories', () => {
    configure(true);
    expect(TestBed.inject(OUTBOX)).toBeInstanceOf(DexieOutbox);
    expect(TestBed.inject(OFFLINE_CACHE)).toBeInstanceOf(DexieOfflineCache);
  });

  it('provides connectivity, the placeholder lock and the status handler', () => {
    configure(false);
    expect(TestBed.inject(CONNECTIVITY)).toBe(TestBed.inject(ConnectivityService));
    expect(TestBed.inject(SYNC_LOCK)).toBeInstanceOf(PlaceholderSyncLock);
    expect(TestBed.inject(OFFLINE_OP_HANDLERS).map((h) => h.constructor)).toEqual([
      StatusChangeHandler,
    ]);
  });

  it('the app boots and the store works while SyncService throws (stub)', async () => {
    configure(true);
    await TestBed.inject(ApplicationInitStatus).donePromise;
    TestBed.tick();
    await new Promise((resolve) => setTimeout(resolve));

    const store = TestBed.inject(Store);
    const state = store.selectSignal(syncFeature.selectSyncState);
    expect(state().online).toBe(true);
    expect(state().pendingCount).toBe(0);
  });
});
