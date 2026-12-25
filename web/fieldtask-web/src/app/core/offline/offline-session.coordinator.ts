import { Injectable, effect, inject, untracked } from '@angular/core';
import { AuthService } from '../auth/auth.service';
import { OfflineDbManager } from './db/offline-db-manager';
import { OFFLINE_ENABLED } from './offline.config';
import { SyncService } from './sync.service';

/**
 * Ties the per-user offline database and the sync engine to the session (design 3.12):
 *  - userId set: open `fieldtask-<id>`, run the Q12 stale purge, `sync.start(id)`; the same user
 *    coming back after the session ended (expireSession, US-8.5) is also `resume()`d.
 *  - userId null: `sync.stop()` ONLY. The database is never deleted here; that is the logout flow (B13).
 * Flag off: does nothing, so no IndexedDB is opened (US-1.2). Every failure is logged and swallowed:
 * offline support must never break login or browsing. Changes are processed one at a time, in order.
 */
@Injectable({ providedIn: 'root' })
export class OfflineSessionCoordinator {
  private readonly auth = inject(AuthService);
  private readonly sync = inject(SyncService);
  private readonly dbManager = inject(OfflineDbManager);
  private chain: Promise<void> = Promise.resolve();
  /** User whose engine is running. */
  private activeUserId: number | null = null;
  /** User whose engine was stopped because the session ended; the same user returning resumes. */
  private stoppedUserId: number | null = null;

  constructor() {
    if (!inject(OFFLINE_ENABLED)) return;
    effect(() => {
      const userId = this.auth.userId();
      untracked(() => this.enqueue(() => this.onUserChanged(userId)));
    });
  }

  /** Resolves when everything queued so far has finished (used by tests). */
  whenIdle(): Promise<void> {
    return this.chain;
  }

  private enqueue(work: () => Promise<void>): void {
    this.chain = this.chain.then(work).catch((error) => warn('session change failed', error));
  }

  private async onUserChanged(userId: number | null): Promise<void> {
    if (userId === null) return this.onSessionEnded();
    if (this.activeUserId === userId) return;
    if (this.activeUserId !== null) await this.stopEngine();

    try {
      await this.dbManager.open(userId);
    } catch (error) {
      // No usable database (blocked, private mode, ...): the app keeps working online.
      warn(`could not open the offline database for user ${userId}`, error);
      return;
    }
    try {
      await this.dbManager.purgeStale(userId);
    } catch (error) {
      warn('stale database purge failed', error);
    }

    const returning = this.stoppedUserId === userId;
    this.stoppedUserId = null;
    this.activeUserId = userId;
    try {
      await this.sync.start(userId);
      // stop() released the lock and triggers, so a returning user needs start() first and
      // resume() to clear the 401 pause.
      if (returning) this.sync.resume();
    } catch (error) {
      warn('sync could not start', error);
    }
  }

  private async onSessionEnded(): Promise<void> {
    if (this.activeUserId === null) return;
    this.stoppedUserId = this.activeUserId;
    await this.stopEngine();
  }

  private async stopEngine(): Promise<void> {
    this.activeUserId = null;
    try {
      await this.sync.stop();
    } catch (error) {
      warn('sync could not stop', error);
    }
  }
}

function warn(message: string, error: unknown): void {
  console.warn(`[offline] ${message}`, error);
}
