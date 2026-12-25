import type { TaskListItemDto } from '../../models/task.models';
import type { OutboxOp } from '../db/offline-db.models';

// Plain fixtures for the offline specs (no test-framework imports, so the app build can include it).
let nextUserId = 1000;

/** A fresh user id gives a fresh database name (fieldtask-<id>), so tests never share a database. */
export function newUserId(): number {
  return nextUserId++;
}

export function makeTask(id: number, overrides: Partial<TaskListItemDto> = {}): TaskListItemDto {
  return {
    id,
    title: `Task ${id}`,
    status: 'Assigned',
    priority: 1,
    createdAt: '2026-12-01T08:00:00Z',
    technicianId: 7,
    technicianName: 'Tech',
    rowVersion: `rv-${id}`,
    ...overrides,
  };
}

export const TEST_TASK = makeTask(12);

export function makeOp(opId: string, key: string, overrides: Partial<OutboxOp> = {}): OutboxOp {
  const [kind, id] = key.split(':');
  return {
    opId,
    type: 'changeStatus',
    entityRef: { kind: kind as 'server' | 'temp', id: kind === 'server' ? Number(id) : id },
    entityKey: key,
    dependsOn: null,
    payload: { status: 'Done', rowVersion: 'rv' },
    idempotencyKey: opId,
    status: 'pending',
    attempts: 0,
    nextAttemptAt: 0,
    createdAt: 1,
    ...overrides,
  };
}
