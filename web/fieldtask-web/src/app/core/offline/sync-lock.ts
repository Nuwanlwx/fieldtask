import { InjectionToken } from '@angular/core';

/**
 * Single-tab guard for the sync engine (US-7.4): only the tab that holds the named lock drains
 * the outbox. WebLocksSyncLock (navigator.locks) is human-written in H1; tests use FakeSyncLock.
 */
export interface SyncLock {
  /**
   * Queues for the lock `name`. `onAcquired` runs when this tab holds it (immediately, or later
   * when another holder releases or closes). `onLost` runs if a held lock is taken away.
   * Returns a release function (idempotent) that also cancels a pending request.
   */
  acquire(name: string, onAcquired: () => void, onLost?: () => void): () => void;
}

/** Provided by provide-offline (B9) and by the offline test bed; no default factory. */
export const SYNC_LOCK = new InjectionToken<SyncLock>('SYNC_LOCK');
