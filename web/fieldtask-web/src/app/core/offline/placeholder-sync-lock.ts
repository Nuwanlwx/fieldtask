import type { SyncLock } from './sync-lock';

/**
 * PLACEHOLDER (B9) until the human writes WebLocksSyncLock in H1: grants the lock immediately,
 * to this tab only. It does NOT stop two tabs from draining the same outbox (US-7.4), which is
 * harmless while the engine is a stub. H1: replace with WebLocksSyncLock in provide-offline.ts.
 */
export class PlaceholderSyncLock implements SyncLock {
  acquire(_name: string, onAcquired: () => void): () => void {
    onAcquired();
    return () => undefined;
  }
}
