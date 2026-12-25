import type { Provider, Type } from '@angular/core';
import { InjectionToken } from '@angular/core';
import type { TaskDetailDto } from '../../models/task.models';
import type { EntityRef, OutboxOp, TaskSnapshot } from '../db/offline-db.models';

/** Maps a temporary (offline-created) entity to its server identity (slice 2). */
export interface IdMapping {
  from: EntityRef;
  to: EntityRef;
}

/** One "mine vs server" row for the conflict dialog; plain text, rendered escaped. */
export interface ConflictField {
  label: string;
  mine: string;
  server: string;
}

export interface SuccessOutcome {
  server: TaskDetailDto;
  idMapping?: IdMapping;
}

/**
 * One implementation per offline operation type. The sync engine only talks to this contract,
 * so a new operation needs a new handler and a registration line, never an engine change.
 */
export interface OfflineOpHandler<P, R> {
  /** e.g. 'changeStatus'. Unique across the registry. */
  readonly type: string;
  /** One HTTP call via TaskApiService with Idempotency-Key = op.idempotencyKey and syncRequestContext(). Must not catch. */
  send(op: OutboxOp<P>): Promise<R>;
  /** Pure: the user's intent applied to the local view (null = entity not cached yet, for slice 2 create). */
  applyOptimistic(op: OutboxOp<P>, view: TaskSnapshot | null): TaskSnapshot;
  /** Pure: server truth after 2xx, plus an IdMapping when entityRef.kind === 'temp'. */
  onSuccess(op: OutboxOp<P>, result: R): SuccessOutcome;
  /** Pure: "mine vs server" rows for the conflict dialog (Q10: status, technician; no who/when). */
  describeConflict(op: OutboxOp<P>, current: TaskDetailDto): ConflictField[];
  /** Pure: payload re-based on a newer server version (new rowVersion). */
  rebase(payload: P, current: TaskDetailDto): P;
}

export const OFFLINE_OP_HANDLERS = new InjectionToken<OfflineOpHandler<unknown, unknown>[]>(
  'OFFLINE_OP_HANDLERS',
);

/** Registers a handler class in the multi-provider registry the sync engine reads. */
export function provideOfflineOpHandler(handler: Type<OfflineOpHandler<any, any>>): Provider {
  return [handler, { provide: OFFLINE_OP_HANDLERS, useExisting: handler, multi: true }];
}
