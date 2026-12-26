/**
 * H1: classify/backoff written by the human; engine slice 1 (snapshot$, start/stop, enqueue, view
 * recompute) and slice 2 (drain, triggers, timers, syncNow, resume) written by an agent at the
 * human's request (2026-12-26), as were retryFailed/discardFailed (slice 1b) and WebLocksSyncLock
 * (sync-lock.ts). H1 is complete except resolveConflict (H2).
 *
 * Specs this engine must satisfy without edits: sync-classify.spec.ts, sync.service.spec.ts,
 * sync.extensibility.spec.ts, ops/status-change.handler.spec.ts, testing/fake-note.handler.spec.ts.
 * Design: docs/design/offline-indexeddb.md section 3.5 (API, classify, drain, backoff, triggers).
 * Conflict resolution (resolveConflict) is H2/B8.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { BehaviorSubject, Observable, Subscription, distinctUntilChanged, filter } from 'rxjs';
import { CLOCK, ID_GENERATOR, RANDOM } from '../clock';
import type { TaskDetailDto } from '../models/task.models';
import { CONNECTIVITY } from './connectivity';
import { indicatorsByEntity } from './entity-indicator';
import { entityKey, type EntityRef, type OutboxOp } from './db/offline-db.models';
import { OFFLINE_CACHE } from './offline-cache';
import {
  OFFLINE_OP_HANDLERS,
  type ConflictField,
  type OfflineOpHandler,
} from './ops/offline-op-handler';
import { OUTBOX } from './outbox';
import { SYNC_LOCK } from './sync-lock';

const NOT_IMPLEMENTED = 'Not implemented (H2)';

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
  // 2xx: the server applied the change.
  if (httpStatus >= 200 && httpStatus <= 299) return 'success';
  // Transient: no network (0), request timeout (408), rate limited (429), server errors (5xx).
  // Sending the same request again later can succeed, and the idempotency key makes it safe.
  if (httpStatus === 0 || httpStatus === 408 || httpStatus === 429) return 'retry';
  if (httpStatus >= 500 && httpStatus <= 599) return 'retry';
  // Token expired: the request was fine, the user just needs to log in again. Keep the queue.
  if (httpStatus === 401) return 'pause';
  // Someone else changed the task first (stale rowVersion): the user must choose.
  if (httpStatus === 409) return 'conflict';
  // 400, 403, 404, 422 and anything unexpected: resending the same request won't help.
  return 'fail';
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
  // Exponential backoff: 2 s, 4 s, 8 s ... capped at 5 min. Math.min also tames 2 ** 1999 = Infinity.
  const base = Math.min(300_000, 2_000 * 2 ** (attempt - 1));
  // Equal jitter: half fixed, half random, so many clients don't all retry at the same instant.
  const delay = base / 2 + random() * (base / 2);

  const retryAfterMs = parseRetryAfterMs(retryAfter, now);
  // The server's Retry-After can only lengthen the wait, never shorten it. Not capped: the server asked.
  return retryAfterMs === null ? delay : Math.max(delay, retryAfterMs);
}
/** Retry-After is either whole seconds ("120") or an HTTP-date. Anything else is ignored (null). */
function parseRetryAfterMs(retryAfter: string | null, now: number): number | null {
  if (retryAfter === null) return null;
  const value = retryAfter.trim();
  if (value === '') return null;
  // Digits only: rejects "-5", "1.5", "Infinity", "abc123" (Number('') would be 0, a trap).
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? date - now : null;
}

/** What the engine needs to know about a failed HTTP call (ProblemDetails fields are optional). */
interface SendFailure {
  status: number;
  title?: string;
  detail?: string;
  correlationId?: string;
  retryAfter: string | null;
  /** Only a 409 body carries this: the server's version of the task. */
  current?: TaskDetailDto;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The error body is untrusted: read each field defensively, never assume ProblemDetails. */
function toSendFailure(error: HttpErrorResponse): SendFailure {
  const body: unknown = error.error;
  const problem =
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const current = problem['current'];
  return {
    status: error.status,
    title: stringOrUndefined(problem['title']),
    detail: stringOrUndefined(problem['detail']),
    correlationId: stringOrUndefined(problem['correlationId']),
    retryAfter: error.headers?.get('Retry-After') ?? null,
    current:
      typeof current === 'object' && current !== null ? (current as TaskDetailDto) : undefined,
  };
}

/** After one send: keep draining, or end this pass (offline, or paused by a 401). */
type StepResult = 'continue' | 'stop';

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

  /** Op attempts at which the UI says "still trying" (Q6, US-8.9). */
  private static readonly STILL_TRYING_ATTEMPTS = 10;

  // BehaviorSubject replays the latest value to late subscribers (decision #6). Before start()
  // that value is the empty snapshot below.
  private readonly snapshotSubject = new BehaviorSubject<OutboxSnapshot>({
    pendingCount: 0,
    conflicts: [],
    failed: [],
    byEntity: {},
    paused: false,
    stillTrying: false,
  });
  readonly snapshot$: Observable<OutboxSnapshot> = this.snapshotSubject.asObservable();

  // Engine state. `paused` is only cleared by resume() (never by start()): the coordinator relies on that.
  private paused = false;
  private lockHeld = false;
  private userId: number | null = null;
  private releaseLock: (() => void) | null = null;

  // Drain state. One pass at a time: a trigger that arrives mid-pass only asks for one more pass.
  private draining = false;
  private drainAgain = false;
  // Set by a 429: nothing is sent before this time (the server asked the whole client to slow down).
  private globalNotBefore = 0;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private triggers = new Subscription();
  // enqueue calls queue behind each other here, so two concurrent calls cannot read the same "last op".
  private enqueueTail: Promise<unknown> = Promise.resolve();

  // Handlers are looked up by op type, so build the lookup table once: O(1) per enqueue.
  private readonly handlerMap = new Map<string, OfflineOpHandler<unknown, unknown>>(
    this.handlers.map((handler) => [handler.type, handler]),
  );

  private handlerFor(type: string): OfflineOpHandler<unknown, unknown> | undefined {
    return this.handlerMap.get(type);
  }

  /** Acquire the lock, subscribe the triggers, first drain. Must resolve even if the lock is not granted. */
  async start(userId: number): Promise<void> {
    this.userId = userId;
    this.subscribeTriggers();
    // acquire() never blocks us: if another tab holds the lock, onAcquired runs later.
    this.releaseLock = this.lock.acquire(
      `fieldtask-sync-${userId}`,
      () => {
        this.lockHeld = true;
        this.requestDrain();
      },
      () => {
        // Another tab drains now: stop sending and drop our timer (the next holder has its own).
        this.lockHeld = false;
        this.cancelWakeTimer();
      },
    );
    await this.emitSnapshot();
  }

  /** Release the lock and cancel timers (logout). */
  async stop(): Promise<void> {
    this.triggers.unsubscribe();
    this.cancelWakeTimer();
    this.releaseLock?.();
    this.releaseLock = null;
    this.lockHeld = false;
    this.globalNotBefore = 0;
  }

  /** Every reason to look at the queue again, except the retry timer (see scheduleWake). */
  private subscribeTriggers(): void {
    this.triggers.unsubscribe(); // start() twice must not double-subscribe
    this.triggers = new Subscription();
    // Only "became online" matters. distinctUntilChanged ignores the repeated `true` that
    // reportSuccess() emits after every successful send, which would otherwise re-trigger forever.
    this.triggers.add(
      this.connectivity.online$
        .pipe(
          distinctUntilChanged(),
          filter((online) => online),
        )
        .subscribe(() => this.requestDrain()),
    );
    // Ops queued by another tab (and our own writes) reach the lock holder through the shared DB.
    this.triggers.add(this.outbox.changes$.subscribe(() => this.requestDrain()));
  }

  /**
   * Durable first, then everything else: the op is in IndexedDB before the promise resolves, so
   * "saved offline" is never a lie (US-3.1). The UI is updated by recomputing the view, not by
   * reverting anything later (design 3.4).
   */
  enqueue<P>(type: string, entityRef: EntityRef, payload: P): Promise<OutboxOp<P>> {
    // Chain behind the previous call: "read the entity's last op, then add mine" must not interleave
    // with another enqueue, or both would depend on the same op (US-3.3).
    const result = this.enqueueTail.then(() => this.enqueueNow(type, entityRef, payload));
    // The chain itself must survive a rejected call, so later enqueues still run.
    this.enqueueTail = result.catch(() => undefined);
    return result;
  }

  private async enqueueNow<P>(
    type: string,
    entityRef: EntityRef,
    payload: P,
  ): Promise<OutboxOp<P>> {
    // Decision #1: an op type nobody can replay would sit in the queue forever, so refuse it.
    if (!this.handlerFor(type)) throw new Error(`No offline handler registered for '${type}'`);

    const key = entityKey(entityRef);
    // US-3.3: ops on one entity run in order, so this op waits for the entity's latest queued op.
    const previous = (await this.outbox.forEntity(key)).at(-1);
    const opId = this.newId();
    const now = this.clock.now();
    const op: OutboxOp<P> = {
      opId,
      type,
      entityRef,
      entityKey: key,
      dependsOn: previous?.opId ?? null,
      payload,
      idempotencyKey: opId, // the server dedupes retries on this key
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now, // due immediately
      createdAt: now,
    };

    const stored = (await this.outbox.add(op as OutboxOp)) as OutboxOp<P>;
    await this.recomputeView(key);
    await this.emitSnapshot();
    this.requestDrain();
    return stored;
  }

  /** Publishes counts and per-entity indicators computed from the durable outbox. O(n) for n ops. */
  private async emitSnapshot(): Promise<void> {
    const ops = await this.outbox.all();
    this.snapshotSubject.next({
      pendingCount: ops.length, // pending + failed + conflict (US-11.3)
      byEntity: indicatorsByEntity(ops),
      conflicts: ops
        .filter((op) => op.status === 'conflict')
        .map((op) => ({
          entityKey: op.entityKey,
          opId: op.opId,
          fields: op.conflict?.fields ?? [],
        })),
      failed: ops
        .filter((op) => op.status === 'failed')
        .map((op) => ({
          entityKey: op.entityKey,
          opId: op.opId,
          type: op.type,
          status: op.lastError?.status ?? 0,
          detail: op.lastError?.detail ?? null,
          correlationId: op.lastError?.correlationId ?? null,
        })),
      paused: this.paused,
      stillTrying: ops.some((op) => op.attempts >= SyncService.STILL_TRYING_ATTEMPTS),
    });
  }

  /**
   * No revert needed (design 3.4): the view is always the server state with the remaining queued
   * ops replayed on top, in order. Removing or changing an op just means recomputing.
   */
  private async recomputeView(key: string): Promise<void> {
    const cached = await this.cache.getTask(key);
    if (!cached) return; // entity not cached yet (slice 2: offline create)
    let view = cached.server;
    for (const op of await this.outbox.forEntity(key)) {
      view = this.handlerFor(op.type)?.applyOptimistic(op, view) ?? view;
    }
    await this.cache.setView(key, view);
  }

  /** Manual "sync now". Still respects pause, offline and the lock: those are safety guards. */
  syncNow(): void {
    this.requestDrain();
  }

  /** After re-login as the same user (US-8.5). The queue and idempotency keys are untouched. */
  resume(): void {
    this.paused = false;
    this.fireAndForget(this.emitSnapshot());
    this.requestDrain();
  }

  // ---- drain (design 3.5) -------------------------------------------------------------------

  /**
   * Single-flight: if a pass is running, remember that something changed and run exactly one more
   * pass afterwards. Without this, two overlapping passes could send the same op twice.
   */
  private requestDrain(): void {
    if (this.draining) {
      this.drainAgain = true;
      return;
    }
    this.fireAndForget(this.drainLoop());
  }

  private async drainLoop(): Promise<void> {
    this.draining = true;
    try {
      do {
        this.drainAgain = false;
        await this.drainPass();
      } while (this.drainAgain);
    } finally {
      this.draining = false;
    }
  }

  /**
   * One pass: keep picking the next sendable op and sending it. The queue is re-read before every
   * send, so state written by the previous step (a rebased payload, a new backoff time, a failed
   * status) is seen without the pass keeping its own bookkeeping.
   */
  private async drainPass(): Promise<void> {
    while (this.canDrain()) {
      const ops = await this.outbox.all();
      const now = this.clock.now();
      if (now < this.globalNotBefore) {
        this.scheduleWake(ops, now); // a 429 is holding the whole queue
        return;
      }
      const op = this.findNextSendable(ops, now);
      if (!op) {
        this.scheduleWake(ops, now);
        return;
      }
      if ((await this.sendOne(op)) === 'stop') return;
    }
  }

  /** Re-checked before every op, so losing the lock, going offline or a 401 ends the pass quickly. */
  private canDrain(): boolean {
    return !this.paused && this.lockHeld && this.connectivity.online();
  }

  /**
   * First op in seq order that may be sent now. A task whose earliest op cannot go (failed,
   * conflict, waiting for its backoff or for the op it depends on) blocks every later op of that
   * same task (US-7.2), but other tasks go on. O(n) with Set lookups.
   */
  private findNextSendable(ops: OutboxOp[], now: number): OutboxOp | undefined {
    const queuedIds = new Set(ops.map((op) => op.opId));
    const blocked = new Set<string>();
    for (const op of ops) {
      if (blocked.has(op.entityKey)) continue;
      const waitingForDependency = op.dependsOn !== null && queuedIds.has(op.dependsOn);
      const notDue = op.nextAttemptAt > now;
      if (op.status !== 'pending' || waitingForDependency || notDue) {
        blocked.add(op.entityKey);
        continue;
      }
      return op;
    }
    return undefined;
  }

  /** Send one op, apply the outcome, publish the new snapshot. */
  private async sendOne(op: OutboxOp): Promise<StepResult> {
    const handler = this.handlerFor(op.type);
    if (!handler) {
      await this.markFailed(op, { status: 0, title: `No handler for op type '${op.type}'` });
      await this.emitSnapshot();
      return 'continue';
    }

    let result: unknown;
    try {
      result = await handler.send(op);
    } catch (error) {
      const step = await this.handleSendError(op, handler, error);
      await this.emitSnapshot();
      return step;
    }
    // Outside the try on purpose: a storage error while applying a success is not an HTTP failure.
    await this.applySuccess(op, handler, result);
    this.connectivity.reportSuccess();
    await this.emitSnapshot();
    return 'continue';
  }

  /**
   * The server applied the op. Order matters for crash safety: the op is removed LAST. A crash
   * before that resends the op with the same idempotency key, and the server replays its answer,
   * so every earlier step is safe to repeat. (No transaction spans outbox and tasks: the stores
   * expose none.)
   */
  private async applySuccess(
    op: OutboxOp,
    handler: OfflineOpHandler<unknown, unknown>,
    result: unknown,
  ): Promise<void> {
    const { server, idMapping } = handler.onSuccess(op, result);
    let key = op.entityKey;
    if (idMapping) {
      // temp -> server id (slice 2): move queued ops and the cache row before touching the row.
      await this.outbox.remapEntity(idMapping);
      key = entityKey(idMapping.to);
      await this.cache.remapKey(op.entityKey, key);
    }
    await this.cache.putServerTask(server, {});
    await this.rebaseDependents(op.opId, server);
    await this.outbox.remove([op.opId]);
    await this.recomputeView(key);
  }

  /**
   * US-3.3: ops queued behind this one were built on the old rowVersion. The server just bumped it,
   * so re-base them on the result (the idempotency key stays the same).
   */
  private async rebaseDependents(opId: string, server: TaskDetailDto): Promise<void> {
    for (const dependent of await this.outbox.all()) {
      if (dependent.dependsOn !== opId) continue;
      const handler = this.handlerFor(dependent.type);
      if (!handler) continue; // will be failed with "No handler" when its turn comes
      await this.outbox.update({
        ...dependent,
        payload: handler.rebase(dependent.payload, server),
      });
    }
  }

  private async handleSendError(
    op: OutboxOp,
    handler: OfflineOpHandler<unknown, unknown>,
    error: unknown,
  ): Promise<StepResult> {
    if (!(error instanceof HttpErrorResponse)) {
      // A bug in a handler, not the network. Resending the same request would not help.
      const detail = error instanceof Error ? error.message : undefined;
      await this.markFailed(op, { status: 0, title: 'Unexpected error', detail });
      return 'continue';
    }
    const failure = toSendFailure(error);
    switch (classify(failure.status)) {
      case 'retry':
        return this.scheduleRetry(op, failure);
      case 'pause':
        // 401: the request was fine, the token is not. Keep the queue; resume() continues it.
        this.paused = true;
        return 'stop';
      case 'conflict':
        await this.markConflict(op, handler, failure);
        return 'continue';
      case 'success': // not reachable for an error response; treated as a permanent failure
      case 'fail':
        await this.markFailed(op, failure);
        return 'continue';
    }
  }

  /** Transient error: same op, same idempotency key, later. Never becomes `failed` (Q6). */
  private async scheduleRetry(op: OutboxOp, failure: SendFailure): Promise<StepResult> {
    const now = this.clock.now();
    const attempts = op.attempts + 1;
    const delay = nextRetryDelayMs(attempts, failure.retryAfter, now, this.random);
    const nextAttemptAt = now + delay;
    await this.outbox.update({ ...op, attempts, nextAttemptAt });

    // 429 means the server wants the whole client to slow down, not just this task.
    if (failure.status === 429) this.globalNotBefore = nextAttemptAt;

    if (failure.status === 0) {
      // Decision #2: no network means every other op would fail too, so end the pass.
      this.connectivity.reportNetworkFailure();
      return 'stop';
    }
    return 'continue';
  }

  private async markFailed(
    op: OutboxOp,
    failure: Pick<SendFailure, 'status' | 'title' | 'detail' | 'correlationId'>,
  ): Promise<void> {
    const { status, title, detail, correlationId } = failure;
    await this.outbox.update({
      ...op,
      status: 'failed',
      lastError: { status, title, detail, correlationId },
    });
  }

  /** 409: keep the op for the user to resolve; it is never resent automatically (US-9.6). */
  private async markConflict(
    op: OutboxOp,
    handler: OfflineOpHandler<unknown, unknown>,
    failure: SendFailure,
  ): Promise<void> {
    const current = failure.current;
    if (!current) {
      // Decision #4: without the server's version there is nothing to show in a conflict dialog.
      await this.markFailed(op, failure);
      return;
    }
    const fields = handler.describeConflict(op, current);
    await this.outbox.update({ ...op, status: 'conflict', conflict: { current, fields } });
    await this.cache.putServerTask(current, {});
    // Decision #3: the op is still queued, so the replay keeps the user's "mine" in the view.
    await this.recomputeView(op.entityKey);
  }

  // ---- retry timer --------------------------------------------------------------------------

  /**
   * One timer for the earliest moment something may become sendable: the soonest future
   * nextAttemptAt, but never before a 429's not-before time. Triggers (online, enqueue, ...) cover
   * every other reason, so no timer is needed when nothing is waiting for the clock.
   */
  private scheduleWake(ops: OutboxOp[], now: number): void {
    this.cancelWakeTimer();
    if (!this.lockHeld) return;
    const dueTimes = ops
      .filter((op) => op.status === 'pending' && op.nextAttemptAt > now)
      .map((op) => op.nextAttemptAt);
    const earliest = dueTimes.length > 0 ? Math.min(...dueTimes) : null;
    const holdUntil = this.globalNotBefore > now ? this.globalNotBefore : null;

    let wakeAt: number | null;
    if (earliest === null) wakeAt = holdUntil;
    else wakeAt = holdUntil === null ? earliest : Math.max(earliest, holdUntil);
    if (wakeAt === null) return;

    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.requestDrain();
    }, wakeAt - now);
  }

  private cancelWakeTimer(): void {
    if (this.wakeTimer === null) return;
    clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
  }

  /** Nobody awaits these (they run in the background), so an error must be logged, not lost. */
  private fireAndForget(work: Promise<unknown>): void {
    work.catch((error: unknown) => {
      // After stop() (logout) the database may be closed or deleted under a pass that was still
      // running. That failure is expected shutdown noise, not something to report.
      if (this.releaseLock === null) return;
      console.error('SyncService background work failed', error);
    });
  }

  // ---- failed ops (design 3.6, Q4) ----------------------------------------------------------

  /**
   * Q4: the user chose "try again". The op goes back to the front of its task's line as a fresh
   * pending op. Unknown or not-failed ids do nothing (requirements decision 2026-12-26 #5).
   */
  async retryFailed(opId: string): Promise<void> {
    const op = await this.findFailed(opId);
    if (!op) return;
    // A NEW idempotency key: the server may have stored its answer to the old key (the 403/400),
    // and would replay that answer instead of looking at the request again.
    const { lastError: _dropped, ...rest } = op;
    await this.outbox.update({
      ...rest,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: this.clock.now(),
      idempotencyKey: this.newId(),
    });
    await this.afterFailedOpChange(op.entityKey);
  }

  /**
   * Q4: the user chose "discard". Ops queued behind it were built on top of it, so they go too;
   * the view is recomputed from the server state, which is the "revert" (design 3.4).
   */
  async discardFailed(opId: string): Promise<void> {
    const op = await this.findFailed(opId);
    if (!op) return;
    await this.outbox.remove(this.dependentChain(await this.outbox.all(), op));
    await this.afterFailedOpChange(op.entityKey);
  }

  private async findFailed(opId: string): Promise<OutboxOp | undefined> {
    const op = (await this.outbox.all()).find((candidate) => candidate.opId === opId);
    return op?.status === 'failed' ? op : undefined;
  }

  /**
   * The op plus everything whose dependsOn chain leads to it. ops are in seq order and an op only
   * depends on an earlier one, so one pass with a Set finds the whole chain: O(n).
   * (Private on purpose: conflict-resolution.ts has its own H2 stub for the same idea.)
   */
  private dependentChain(ops: OutboxOp[], root: OutboxOp): string[] {
    const chain = new Set<string>([root.opId]);
    for (const op of ops) {
      if (op.dependsOn !== null && chain.has(op.dependsOn)) chain.add(op.opId);
    }
    return [...chain];
  }

  private async afterFailedOpChange(key: string): Promise<void> {
    await this.recomputeView(key);
    await this.emitSnapshot();
    this.requestDrain();
  }

  /** Delegates to conflict-resolution.ts (H2/B8). */
  resolveConflict(opId: string, choice: 'keepMine' | 'discardMine'): Promise<void> {
    void [opId, choice];
    return notImplemented();
  }
}
