import type { TaskDetailDto, TaskListItemDto, TaskNoteDto } from '../../models/task.models';
import type { ConflictField } from '../ops/offline-op-handler';

export interface EntityRef {
  kind: 'server' | 'temp';
  id: number | string;
}

/** Index key for an entity, e.g. 'server:12' or (slice 2) 'temp:<uuid>'. */
export function entityKey(ref: EntityRef): string {
  return `${ref.kind}:${ref.id}`;
}

export type TaskSnapshot = TaskListItemDto & { notes?: TaskNoteDto[] };

export interface CachedTask {
  key: string;
  /** Last state confirmed by the server. */
  server: TaskSnapshot;
  /** server with the optimistic ops replayed. */
  view: TaskSnapshot;
  // 0/1 because booleans are not indexable in IndexedDB.
  assignedToMe: 0 | 1;
  detailCached: 0 | 1;
  cachedAt: number;
}

export interface OutboxOp<P = unknown> {
  seq?: number;
  opId: string;
  type: string;
  entityRef: EntityRef;
  entityKey: string;
  /** opId of the op this one waits for. */
  dependsOn: string | null;
  payload: P;
  /** = opId at enqueue; rotated on "keep mine". */
  idempotencyKey: string;
  // 'in flight' is memory-only so a crash resends (US-7.7).
  status: 'pending' | 'failed' | 'conflict';
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  lastError?: { status: number; title?: string; detail?: string; correlationId?: string };
  conflict?: { current: TaskDetailDto; fields: ConflictField[] };
}

export interface MetaEntry {
  key: string;
  value: unknown;
}

/** The outbox could not persist a write even after evicting cache rows: the change is NOT saved. */
export class StorageFullError extends Error {
  constructor() {
    super('Offline storage is full');
    this.name = 'StorageFullError';
  }
}
