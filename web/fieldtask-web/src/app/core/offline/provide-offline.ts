import {
  EnvironmentProviders,
  inject,
  makeEnvironmentProviders,
  provideAppInitializer,
} from '@angular/core';
import { CLOCK } from '../clock';
import { NotificationService } from '../notifications/notification.service';
import { CONNECTIVITY } from './connectivity';
import { ConnectivityService } from './connectivity.service';
import { OfflineDbManager } from './db/offline-db-manager';
import { InMemoryOfflineCache, InMemoryOutbox } from './in-memory-offline-store';
import { DexieOfflineCache, OFFLINE_CACHE } from './offline-cache';
import { OfflineSessionCoordinator } from './offline-session.coordinator';
import { OFFLINE_ENABLED } from './offline.config';
import { provideOfflineOpHandler } from './ops/offline-op-handler';
import { StatusChangeHandler } from './ops/status-change.handler';
import { DexieOutbox, OUTBOX } from './outbox';
import { PlaceholderSyncLock } from './placeholder-sync-lock';
import { SYNC_LOCK } from './sync-lock';

/**
 * Offline providers (design 3.1). Flag on: Dexie repositories over the per-user database that
 * OfflineSessionCoordinator opens. Flag off: in-memory repositories, no IndexedDB is touched (US-1.2).
 * Register new op handlers here (and in DEFAULT_TEST_HANDLERS of the test bed).
 */
export function provideOffline(): EnvironmentProviders {
  return makeEnvironmentProviders([
    {
      provide: OUTBOX,
      useFactory: () =>
        inject(OFFLINE_ENABLED) ? new DexieOutbox(inject(OfflineDbManager)) : new InMemoryOutbox(),
    },
    {
      provide: OFFLINE_CACHE,
      useFactory: () =>
        inject(OFFLINE_ENABLED)
          ? new DexieOfflineCache(
              inject(OfflineDbManager),
              inject(NotificationService),
              inject(CLOCK),
            )
          : new InMemoryOfflineCache(inject(CLOCK), inject(OUTBOX)),
    },
    // H1: replace with WebLocksSyncLock. Placeholder: grants at once, no cross-tab exclusion.
    { provide: SYNC_LOCK, useClass: PlaceholderSyncLock },
    { provide: CONNECTIVITY, useExisting: ConnectivityService },
    provideOfflineOpHandler(StatusChangeHandler),
    // Constructing the coordinator starts reacting to the session (it is a no-op with the flag off).
    provideAppInitializer(() => {
      inject(OfflineSessionCoordinator);
    }),
    // B12 (service worker): flag-off unregister + ngsw cache clear initializer and the SwUpdate ->
    // SwActions.updateAvailable bridge go here. Not part of B9.
  ]);
}
