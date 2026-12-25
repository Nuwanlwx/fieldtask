// TEST-ONLY: helpers shared by the sync engine specs (B7). Nothing in the app may import this file.
// They drive the engine only through its public API, fake timers and the HTTP test backend, so a
// spec never depends on how the engine is written.
import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { API_BASE_URL } from '../../api-config';
import type { TaskDetailDto } from '../../models/task.models';
import type { OutboxSnapshot, SyncService } from '../sync.service';
import { makeTask } from './offline-fixtures';
import type { ExpectedRequest, OfflineTestBed } from './offline-test-bed';

/** One tick of the fake clock by 0 ms: lets promises and IndexedDB callbacks (real setImmediate) run. */
export async function turn(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

/** Lets the engine do everything it is going to do right now. Use before "nothing happened" checks. */
export async function settle(turns = 25): Promise<void> {
  for (let i = 0; i < turns; i++) await turn();
}

/** Moves the fake clock (timers and Date) and settles. */
export async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle(5);
}

/** Retries `check` (one fake tick apart) until it stops throwing; rethrows the last failure. */
export async function eventually<T>(check: () => T | Promise<T>, maxTurns = 300): Promise<T> {
  let last: unknown = new Error('eventually: never ran');
  for (let i = 0; i < maxTurns; i++) {
    try {
      return await check();
    } catch (error) {
      last = error;
    }
    await turn();
  }
  throw last;
}

/** Waits until the code under test has made exactly one matching request. */
export function nextRequest(
  bed: OfflineTestBed,
  method: string,
  path: string,
): Promise<ExpectedRequest> {
  return eventually(() => bed.api.expect(method, path));
}

/** After settling, no request that was not already taken with nextRequest may be open. */
export async function expectNoRequest(bed: OfflineTestBed): Promise<void> {
  await settle();
  bed.api.verify();
}

export interface SnapshotWatcher {
  /** The latest snapshot; rethrows an error the stream raised; throws if nothing was emitted. */
  latest(): OutboxSnapshot;
  readonly history: readonly OutboxSnapshot[];
  unsubscribe(): void;
}

const openWatchers: SnapshotWatcher[] = [];

/** Subscribe BEFORE `start()` so no emission is missed. The test bed closes it in destroy(). */
export function watchSnapshots(sync: SyncService): SnapshotWatcher {
  const history: OutboxSnapshot[] = [];
  let error: unknown;
  const subscription = sync.snapshot$.subscribe({
    next: (snapshot) => history.push(snapshot),
    error: (e: unknown) => (error = e),
  });
  const watcher: SnapshotWatcher = {
    latest() {
      if (error) throw error;
      const last = history.at(-1);
      if (!last) throw new Error('snapshot$ has not emitted yet');
      return last;
    },
    history,
    unsubscribe: () => subscription.unsubscribe(),
  };
  openWatchers.push(watcher);
  return watcher;
}

export function closeSnapshotWatchers(): void {
  for (const watcher of openWatchers.splice(0)) watcher.unsubscribe();
}

/** A server task as returned by GET/PUT (TaskDetailDto). */
export function detail(id: number, overrides: Partial<TaskDetailDto> = {}): TaskDetailDto {
  return { ...makeTask(id), notes: [], ...overrides };
}

/** An API error body: ProblemDetails plus the correlation id every API error carries. */
export function problem(status: number, extra: Record<string, unknown> = {}) {
  return {
    type: 'about:blank',
    title: `Problem ${status}`,
    status,
    detail: `detail ${status}`,
    correlationId: `corr-${status}`,
    ...extra,
  };
}

export interface ScriptedReply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface LoggedRequest {
  method: string;
  path: string;
  idempotencyKey: string | null;
  body: unknown;
}

/**
 * Answers requests from a script, whatever order the engine sends them in:
 * `on('PUT', '/tasks/1/status', {status: 200, ...}, {status: 503})` gives the first request that
 * reply and the second one the next. Status 0 is a network error. An unscripted request throws.
 */
export class ScriptedServer {
  readonly log: LoggedRequest[] = [];
  private readonly script = new Map<string, ScriptedReply[]>();

  on(method: string, path: string, ...replies: ScriptedReply[]): this {
    this.script.set(`${method} ${API_BASE_URL}${path}`, replies);
    return this;
  }

  /** Answers everything currently open; returns how many requests it answered. */
  answerOpen(): number {
    const open = TestBed.inject(HttpTestingController).match(() => true);
    for (const pending of open) {
      const { method, urlWithParams: url } = pending.request;
      const path = url.startsWith(API_BASE_URL) ? url.slice(API_BASE_URL.length) : url;
      this.log.push({
        method,
        path,
        idempotencyKey: pending.request.headers.get('Idempotency-Key'),
        body: pending.request.body,
      });
      const reply = this.script.get(`${method} ${url}`)?.shift();
      if (!reply) throw new Error(`Unscripted request: ${method} ${url}`);
      if (reply.status === 0) pending.error(new ProgressEvent('error'));
      else {
        pending.flush(reply.body ?? null, {
          status: reply.status,
          statusText: `HTTP ${reply.status}`,
          headers: reply.headers ?? {},
        });
      }
    }
    return open.length;
  }

  /** Keeps answering until `idleTurns` consecutive ticks bring no new request. Time never moves. */
  async run(idleTurns = 40): Promise<void> {
    let idle = 0;
    while (idle < idleTurns) {
      await turn();
      idle = this.answerOpen() > 0 ? 0 : idle + 1;
    }
  }

  requestsTo(path: string): LoggedRequest[] {
    return this.log.filter((entry) => entry.path === path);
  }
}
