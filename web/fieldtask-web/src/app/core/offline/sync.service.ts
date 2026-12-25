/**
 * HUMAN-OWNED (task H1): this file is a compiling STUB. Every body throws on purpose so the
 * specs below fail until the engine is written. Do not add logic here from an agent.
 *
 * Your target (they must all pass without edits to the specs):
 *   - sync-classify.spec.ts        classify() table and nextRetryDelayMs() backoff
 *   - sync.service.spec.ts         the engine, through the offline test bed
 *   - sync.extensibility.spec.ts   a second op type end to end, no engine change (US-12)
 *   - ops/status-change.handler.spec.ts and testing/fake-note.handler.spec.ts, contract case 10
 * Design: docs/design/offline-indexeddb.md section 3.5 (API, classify, drain, backoff, triggers).
 * Conflict resolution (resolveConflict, keep mine / discard mine) is H2/B8, not covered here.
 */
import { Injectable, inject } from '@angular/core';
import { Observable, throwError } from 'rxjs';
import { CLOCK, ID_GENERATOR, RANDOM } from '../clock';
import { CONNECTIVITY } from './connectivity';
import type { EntityRef, OutboxOp } from './db/offline-db.models';
import { OFFLINE_CACHE } from './offline-cache';
import { OFFLINE_OP_HANDLERS, type ConflictField } from './ops/offline-op-handler';
import { OUTBOX } from './outbox';
import { SYNC_LOCK } from './sync-lock';

const NOT_IMPLEMENTED = 'Not implemented (H1)';

function notImplemented(): never {
  throw new Error(NOT_IMPLEMENTED);
}

export type SyncAction = 'success' | 'retry' | 'pause' | 'fail' | 'conflict';

/** What the engine publishes (design 3.5 / 3.8). `pendingCount` counts every op still queued. */
export interface OutboxSnapshot {
  /** Pending + failed + conflict ops: everything not yet completed (US-11.3). */
  pendingCount: number;
  conflicts: { entityKey: string; opId: string; fields: ConflictField[] }[];
  failed: {
    entityKey: string;
    opId: string;
    type: string;
    status: number;
    detail: string | null;
    correlationId: string | null;
  }[];
  /** Indicator per entity key; precedence conflict > failed > pending (US-10.2). */
  byEntity: Record<string, 'pending' | 'failed' | 'conflict'>;
  paused: boolean;
  /** True while a queued op has been tried 10 or more times (Q6, US-8.9). */
  stillTrying: boolean;
}

/** Pure: how the engine reacts to an HTTP status (design 3.5 table). */
export function classify(httpStatus: number): SyncAction {
  void httpStatus;
  return notImplemented();
}

/**
 * Pure: delay before the next attempt. `attempt` counts failures so far (1 = first retry).
 * base = min(300_000, 2_000 * 2^(attempt - 1)); equal jitter base/2 + random() * base/2;
 * a valid Retry-After (seconds or HTTP-date, relative to `now`) raises it: max(delay, retryAfterMs).
 */
export function nextRetryDelayMs(
  attempt: number,
  retryAfter: string | null,
  now: number,
  random: () => number,
): number {
  void [attempt, retryAfter, now, random];
  return notImplemented();
}

@Injectable({ providedIn: 'root' })
export class SyncService {
  private readonly outbox = inject(OUTBOX);
  private readonly cache = inject(OFFLINE_CACHE);
  private readonly handlers = inject(OFFLINE_OP_HANDLERS);
  private readonly lock = inject(SYNC_LOCK);
  private readonly connectivity = inject(CONNECTIVITY);
  private readonly clock = inject(CLOCK);
  private readonly random = inject(RANDOM);
  private readonly newId = inject(ID_GENERATOR);

  readonly snapshot$: Observable<OutboxSnapshot> = throwError(() => new Error(NOT_IMPLEMENTED));

  /** Acquire the lock, subscribe the triggers, first drain. Must resolve even if the lock is not granted. */
  start(userId: number): Promise<void> {
    void userId;
    return notImplemented();
  }

  /** Release the lock and cancel timers (logout). */
  stop(): Promise<void> {
    return notImplemented();
  }

  enqueue<P>(type: string, entityRef: EntityRef, payload: P): Promise<OutboxOp<P>> {
    void [type, entityRef, payload];
    return notImplemented();
  }

  syncNow(): void {
    notImplemented();
  }

  /** After re-login as the same user (US-8.5). */
  resume(): void {
    notImplemented();
  }

  retryFailed(opId: string): Promise<void> {
    void opId;
    return notImplemented();
  }

  discardFailed(opId: string): Promise<void> {
    void opId;
    return notImplemented();
  }

  /** Delegates to conflict-resolution.ts (H2/B8). */
  resolveConflict(opId: string, choice: 'keepMine' | 'discardMine'): Promise<void> {
    void [opId, choice];
    return notImplemented();
  }
}
