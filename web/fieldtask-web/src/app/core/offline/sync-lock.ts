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

/**
 * The real lock: the browser's Web Locks API (navigator.locks). The browser keeps one holder per
 * lock name across every tab of the origin, hands the lock to the next waiter when the holder
 * calls release or its tab closes or crashes, so a dead tab never blocks sync forever.
 */
export class WebLocksSyncLock implements SyncLock {
  /**
   * `onLost` is never called: Web Locks cannot take a lock away from a holder unless some code
   * asks with `{ steal: true }`, which we never do. The parameter exists for the interface only.
   */
  acquire(name: string, onAcquired: () => void, _onLost?: () => void): () => void {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks) {
      // Degraded mode: without the API two tabs could drain the same outbox. The idempotency keys
      // make a double send harmless to the data, so we keep working but say so once.
      console.warn('navigator.locks is not available: sync runs without single-tab protection');
      onAcquired();
      return () => undefined;
    }

    // Aborting cancels a request that is still waiting in line. After it is granted it does nothing.
    const abort = new AbortController();
    // The browser holds the lock until this promise settles, so release() settles it.
    let releaseHeld: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (releaseHeld = resolve));

    locks
      .request(name, { signal: abort.signal }, () => {
        onAcquired();
        return held;
      })
      .catch((error: unknown) => {
        // AbortError just means release() ran while we were still queued. Anything else is real.
        if (error instanceof DOMException && error.name === 'AbortError') return;
        console.error('Web Lock request failed', error);
      });

    let released = false;
    return () => {
      if (released) return; // idempotent
      released = true;
      abort.abort();
      releaseHeld();
    };
  }
}

/** Provided by provide-offline (B9) and by the offline test bed; no default factory. */
export const SYNC_LOCK = new InjectionToken<SyncLock>('SYNC_LOCK');
