import type { ConflictField } from '../../../core/offline/ops/offline-op-handler';
import type { EntityIndicator } from '../../../core/offline/entity-indicator';

export interface SyncConflict {
  entityKey: string;
  opId: string;
  fields: ConflictField[];
}

export interface SyncFailure {
  entityKey: string;
  opId: string;
  type: string;
  status: number;
  detail: string | null;
  correlationId: string | null;
}

export interface SyncState {
  online: boolean;
  /** Every op still in the outbox: pending, failed or conflict (US-11.3). */
  pendingCount: number;
  paused: boolean;
  conflicts: SyncConflict[];
  failed: SyncFailure[];
  byEntity: Record<string, EntityIndicator>;
  stillTrying: boolean;
  updateAvailable: boolean;
}

export const initialSyncState: SyncState = {
  online: true,
  pendingCount: 0,
  paused: false,
  conflicts: [],
  failed: [],
  byEntity: {},
  stillTrying: false,
  updateAvailable: false,
};
