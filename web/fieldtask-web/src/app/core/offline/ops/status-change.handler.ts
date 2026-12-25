import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { TaskApiService } from '../../task-api.service';
import type { TaskDetailDto, TaskStatus } from '../../models/task.models';
import type { OutboxOp, TaskSnapshot } from '../db/offline-db.models';
import type { ConflictField, OfflineOpHandler, SuccessOutcome } from './offline-op-handler';

export interface StatusChangePayload {
  status: TaskStatus;
  rowVersion: string;
}

@Injectable()
export class StatusChangeHandler implements OfflineOpHandler<StatusChangePayload, TaskDetailDto> {
  readonly type = 'changeStatus';
  private readonly api = inject(TaskApiService);

  // No catch: the sync engine classifies HTTP errors itself.
  send(op: OutboxOp<StatusChangePayload>): Promise<TaskDetailDto> {
    return firstValueFrom(
      this.api.changeStatus(Number(op.entityRef.id), op.payload, op.idempotencyKey),
    );
  }

  applyOptimistic(op: OutboxOp<StatusChangePayload>, view: TaskSnapshot | null): TaskSnapshot {
    if (!view) throw new Error('changeStatus needs a cached task');
    return { ...view, status: op.payload.status };
  }

  onSuccess(_op: OutboxOp<StatusChangePayload>, result: TaskDetailDto): SuccessOutcome {
    return { server: result };
  }

  describeConflict(op: OutboxOp<StatusChangePayload>, current: TaskDetailDto): ConflictField[] {
    return [
      { label: 'Status', mine: op.payload.status, server: current.status },
      { label: 'Technician', mine: '-', server: current.technicianName ?? 'Unassigned' },
    ];
  }

  rebase(payload: StatusChangePayload, current: TaskDetailDto): StatusChangePayload {
    return { ...payload, rowVersion: current.rowVersion };
  }
}
