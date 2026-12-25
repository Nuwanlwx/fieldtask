// TEST-ONLY: imports vitest and TestBed, so nothing in the app may import this file.
import type { Type } from '@angular/core';
import { EnvironmentInjector, createEnvironmentInjector, signal } from '@angular/core';
import { HttpErrorResponse, provideHttpClient, withInterceptors } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
  type TestRequest,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import Dexie from 'dexie';
import { vi } from 'vitest';
import { API_BASE_URL } from '../../api-config';
import { AuthService } from '../../auth/auth.service';
import { authInterceptor } from '../../auth/auth.interceptor';
import { CLOCK, ID_GENERATOR, RANDOM } from '../../clock';
import { correlationIdInterceptor } from '../../correlation-id.interceptor';
import { NotificationService } from '../../notifications/notification.service';
import { CONNECTIVITY } from '../connectivity';
import { FieldTaskOfflineDb } from '../db/offline-db';
import { DexieOfflineCache, OFFLINE_CACHE } from '../offline-cache';
import {
  OFFLINE_OP_HANDLERS,
  provideOfflineOpHandler,
  type OfflineOpHandler,
} from '../ops/offline-op-handler';
import { StatusChangeHandler } from '../ops/status-change.handler';
import { DexieOutbox, OUTBOX } from '../outbox';
import { SYNC_LOCK } from '../sync-lock';
import { SyncService } from '../sync.service';
import { FakeConnectivity } from './fake-connectivity';
import { FakeSyncLock } from './fake-sync-lock';
import { newUserId } from './offline-fixtures';
import { closeSnapshotWatchers } from './sync-spec-kit';

/**
 * Handler classes registered by default (the "real registry"). Mirrors provide-offline.ts:
 * add a handler to both places.
 */
export const DEFAULT_TEST_HANDLERS: readonly Type<OfflineOpHandler<any, any>>[] = [
  StatusChangeHandler,
];

export interface OfflineTestBedOptions {
  /** Extra handler classes, e.g. FakeNoteHandler. */
  extraHandlers?: readonly Type<OfflineOpHandler<any, any>>[];
  /** Start with a lock that must be granted explicitly (default: granted immediately). */
  lockAutoGrant?: boolean;
}

/** A request the test expects the code under test to have made; answer it with respond/networkError. */
export interface ExpectedRequest {
  readonly request: TestRequest;
  respond(
    status: number,
    body?: Parameters<TestRequest['flush']>[0],
    headers?: Record<string, string>,
  ): void;
  networkError(): void;
}

export interface TestApi {
  /** `path` is relative to API_BASE_URL (e.g. '/tasks/12/status'); absolute URLs are used as is. */
  expect(method: string, path: string): ExpectedRequest;
  /** Fails if a request nobody expected is still open. */
  verify(): void;
}

function toExpected(request: TestRequest): ExpectedRequest {
  return {
    request,
    respond(status, body = null, headers = {}) {
      if (status === 0) return this.networkError();
      request.flush(body, { status, statusText: `HTTP ${status}`, headers });
    },
    networkError() {
      request.error(new ProgressEvent('error'));
    },
  };
}

export function createOfflineTestBed(options: OfflineTestBedOptions = {}) {
  const startedAt = Date.UTC(2026, 11, 24, 8, 0, 0);
  // setImmediate and microtasks stay real: fake-indexeddb schedules with them.
  vi.useFakeTimers({
    now: startedAt,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
  const clock = {
    now: () => Date.now(),
    advance: (ms: number) => vi.advanceTimersByTime(ms),
  };

  let nextId = 1;
  const userId = newUserId();
  const lock = new FakeSyncLock({ autoGrant: options.lockAutoGrant ?? true });
  const connectivity = new FakeConnectivity();
  const auth = {
    userId: signal<number | null>(userId),
    technicianId: signal<number | null>(7),
    getToken: () => 'test-token',
    expireSession: vi.fn<() => void>(),
    logout: vi.fn<() => void>(),
  };
  const notifications = { show: vi.fn<(message: string) => void>() };

  const db = new FieldTaskOfflineDb(userId);
  const source = { current: () => db };
  const cache = new DexieOfflineCache(source, notifications, { now: clock.now });
  const outbox = new DexieOutbox(source);
  const ready = db.openForOwner();

  // A Set: a contract suite may pass a class that is already in the default registry.
  const handlerTypes = [...new Set([...DEFAULT_TEST_HANDLERS, ...(options.extraHandlers ?? [])])];
  TestBed.configureTestingModule({
    providers: [
      provideHttpClient(withInterceptors([correlationIdInterceptor, authInterceptor])),
      provideHttpClientTesting(),
      { provide: CLOCK, useValue: { now: clock.now } },
      { provide: ID_GENERATOR, useValue: () => `op-${nextId++}` },
      { provide: RANDOM, useValue: () => 0.5 },
      { provide: AuthService, useValue: auth },
      { provide: NotificationService, useValue: notifications },
      { provide: OUTBOX, useValue: outbox },
      { provide: OFFLINE_CACHE, useValue: cache },
      { provide: SYNC_LOCK, useValue: lock },
      { provide: CONNECTIVITY, useValue: connectivity },
      ...handlerTypes.map((handler) => provideOfflineOpHandler(handler)),
    ],
  });

  const http = TestBed.inject(HttpTestingController);
  const handlers = TestBed.inject(OFFLINE_OP_HANDLERS, []) as OfflineOpHandler<any, any>[];

  const engines: SyncService[] = [];

  const api: TestApi = {
    expect(method, path) {
      const url = /^https?:/.test(path) ? path : `${API_BASE_URL}${path}`;
      return toExpected(http.expectOne((req) => req.method === method && req.url === url));
    },
    verify: () => http.verify(),
  };

  return {
    userId,
    clock,
    lock,
    connectivity,
    auth,
    notifications,
    api,
    handlers,
    cache,
    outbox,
    db,
    /** Resolves when the per-test database is open. Await it before using cache/outbox. */
    ready,
    /** The real SyncService (root instance) built from the tokens above. Not started: call `start(bed.userId)`. */
    get sync(): SyncService {
      const engine = TestBed.inject(SyncService);
      if (!engines.includes(engine)) engines.push(engine);
      return engine;
    },
    /** A second engine on the same database/lock/connectivity, e.g. to simulate an app restart. */
    createSync(): SyncService {
      const engine = createEnvironmentInjector(
        [SyncService],
        TestBed.inject(EnvironmentInjector),
      ).get(SyncService);
      engines.push(engine);
      return engine;
    },
    /** Runs pending timers and lets pending promises (including IndexedDB callbacks) settle. */
    async flush(): Promise<void> {
      await vi.runOnlyPendingTimersAsync();
      await vi.advanceTimersByTimeAsync(0);
    },
    /** Call from afterEach: closes and deletes the database and restores real timers. */
    async destroy(): Promise<void> {
      closeSnapshotWatchers();
      for (const engine of engines.splice(0)) {
        try {
          await engine.stop();
        } catch {
          // cleanup only: a stopped or never-started engine may refuse
        }
      }
      db.close();
      await Dexie.delete(db.name);
      vi.useRealTimers();
    },
  };
}

export type OfflineTestBed = ReturnType<typeof createOfflineTestBed>;

export function isHttpError(error: unknown): error is HttpErrorResponse {
  return error instanceof HttpErrorResponse;
}
