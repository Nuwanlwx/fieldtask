// TEST-ONLY: uses vitest and the offline test bed; nothing in the app may import this file.
import type { Type } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskDetailDto } from '../../models/task.models';
import {
  entityKey,
  type EntityRef,
  type OutboxOp,
  type TaskSnapshot,
} from '../db/offline-db.models';
import type { OfflineOpHandler } from '../ops/offline-op-handler';
import { SYNC_REQUEST } from '../sync-http-context';
import { createOfflineTestBed, isHttpError, type OfflineTestBed } from './offline-test-bed';
import { makeOp, makeTask } from './offline-fixtures';

export interface OfflineHandlerContractSetup {
  handlerType: Type<OfflineOpHandler<any, any>>;
  /** A server entity the handler works on. */
  entityRef: EntityRef;
  payload: { rowVersion: string } & Record<string, unknown>;
  /** The cached task the optimistic change is applied to. */
  viewFixture: TaskSnapshot;
  /** What the server returns on 2xx (`send` resolves to it). */
  successResponse: TaskDetailDto;
  /** The task a 409 carries as `current`; its rowVersion must differ from payload.rowVersion. */
  conflictCurrent: TaskDetailDto;
  expectRequest: { method: string; path: string };
  /** Set when the handler supports `entityRef.kind = 'temp'` (slice 2): onSuccess must then return an IdMapping. */
  supportsTempEntity?: boolean;
}

const FAILURE_STATUSES = [0, 400, 401, 403, 404, 409, 422, 429, 500, 503];

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * Contract every OfflineOpHandler must satisfy (design 4.2). Cases 1-9 need only the handler;
 * case 10 needs the sync engine and is a todo until B7/H1.
 */
export function runOfflineHandlerContract(name: string, setup: OfflineHandlerContractSetup): void {
  describe(`offline handler contract: ${name}`, () => {
    let bed: OfflineTestBed;
    let handler: OfflineOpHandler<any, any>;

    const makeContractOp = (overrides: Partial<OutboxOp> = {}): OutboxOp =>
      makeOp('op-c1', entityKey(setup.entityRef), {
        type: handler.type,
        entityRef: setup.entityRef,
        payload: structuredClone(setup.payload),
        idempotencyKey: 'key-123',
        ...overrides,
      });

    beforeEach(async () => {
      bed = createOfflineTestBed({ extraHandlers: [setup.handlerType] });
      await bed.ready;
      handler = bed.handlers.find((h) => h instanceof setup.handlerType)!;
    });

    afterEach(() => bed.destroy());

    it('1. type is non-empty and unique in OFFLINE_OP_HANDLERS', () => {
      expect(handler).toBeDefined();
      expect(handler.type.length).toBeGreaterThan(0);
      expect(bed.handlers.filter((h) => h.type === handler.type)).toHaveLength(1);
    });

    it('2. send makes one request with method, url, Idempotency-Key, SYNC_REQUEST and correlation id', async () => {
      const result = handler.send(makeContractOp());
      const expected = bed.api.expect(setup.expectRequest.method, setup.expectRequest.path);
      expected.respond(200, setup.successResponse);

      await expect(result).resolves.toEqual(setup.successResponse);
      const { request } = expected.request;
      expect(request.headers.get('Idempotency-Key')).toBe('key-123');
      expect(request.context.get(SYNC_REQUEST)).toBe(true);
      expect(request.headers.get('X-Correlation-Id')).toBeTruthy();
      expect(request.headers.get('Authorization')).toBe('Bearer test-token');
      bed.api.verify();
    });

    it.each(FAILURE_STATUSES)('3. send rejects with the unchanged status %i', async (status) => {
      const result = handler.send(makeContractOp());
      const outcome = result.then(
        () => null,
        (error: unknown) => error,
      );
      bed.api
        .expect(setup.expectRequest.method, setup.expectRequest.path)
        .respond(status, status === 0 ? null : { title: 'x' });

      const error = await outcome;
      expect(isHttpError(error)).toBe(true);
      expect((error as { status: number }).status).toBe(status);
      // The sync engine owns 401 handling: the interceptor must not end the session.
      expect(bed.auth.expireSession).not.toHaveBeenCalled();
      expect(bed.notifications.show).not.toHaveBeenCalled();
      bed.api.verify();
    });

    it('4. send has no side effects on cache or outbox', async () => {
      await bed.cache.putServerTask(makeTask(12), { assigned: true });
      await bed.outbox.add(makeContractOp({ opId: 'op-other', idempotencyKey: 'op-other' }));
      const before = { task: await bed.cache.getTask('server:12'), ops: await bed.outbox.all() };

      const result = handler.send(makeContractOp());
      bed.api
        .expect(setup.expectRequest.method, setup.expectRequest.path)
        .respond(200, setup.successResponse);
      await result;

      expect(await bed.cache.getTask('server:12')).toEqual(before.task);
      expect(await bed.outbox.all()).toEqual(before.ops);
    });

    it('5. applyOptimistic is pure and returns a view', () => {
      const op = deepFreeze(makeContractOp());
      const view = deepFreeze(structuredClone(setup.viewFixture));

      const first = handler.applyOptimistic(op, view);
      const second = handler.applyOptimistic(op, view);

      expect(first.id).toBe(view.id);
      expect(second).toEqual(first);
    });

    it('6. onSuccess returns the server task; idMapping only for temp entities', () => {
      const op = makeContractOp();
      const outcome = handler.onSuccess(op, setup.successResponse);
      expect(outcome.server.rowVersion).toBe(setup.successResponse.rowVersion);
      expect(outcome.idMapping).toBeUndefined();

      if (!setup.supportsTempEntity) return;
      const tempRef: EntityRef = { kind: 'temp', id: 'tmp-1' };
      const tempOutcome = handler.onSuccess(
        makeContractOp({ entityRef: tempRef, entityKey: entityKey(tempRef) }),
        setup.successResponse,
      );
      expect(tempOutcome.idMapping?.from).toEqual(tempRef);
      expect(tempOutcome.idMapping?.to.kind).toBe('server');
    });

    it('7. describeConflict returns plain-string rows', () => {
      const fields = handler.describeConflict(makeContractOp(), setup.conflictCurrent);
      expect(fields.length).toBeGreaterThanOrEqual(1);
      for (const field of fields) {
        expect(typeof field.label).toBe('string');
        expect(typeof field.mine).toBe('string');
        expect(typeof field.server).toBe('string');
      }
    });

    it('8. rebase takes the server rowVersion, keeps the rest and does not mutate', () => {
      const payload = deepFreeze(structuredClone(setup.payload));
      const rebased = handler.rebase(payload, setup.conflictCurrent);

      expect(rebased.rowVersion).toBe(setup.conflictCurrent.rowVersion);
      expect({ ...rebased, rowVersion: null }).toEqual({ ...setup.payload, rowVersion: null });
      expect(payload).toEqual(setup.payload);
    });

    it('9. payload survives JSON, structured clone and a real IndexedDB round trip', async () => {
      expect(JSON.parse(JSON.stringify(setup.payload))).toEqual(setup.payload);
      expect(structuredClone(setup.payload)).toEqual(setup.payload);

      await bed.outbox.add(makeContractOp());
      const [stored] = await bed.outbox.all();
      expect(stored.payload).toEqual(setup.payload);
    });

    // Needs the sync engine: success removes the op and updates the cache; 503 retries with the
    // same key; 409 -> conflict with fields; 400 -> failed with detail and correlationId; 401 ->
    // paused with the op kept. Enabled by B7 (stub + failing specs) / H1 (engine).
    it.todo('10. through the engine (enabled by B7/H1)');
  });
}
