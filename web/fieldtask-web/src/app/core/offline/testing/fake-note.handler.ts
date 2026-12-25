import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_BASE_URL } from '../../api-config';
import type { TaskDetailDto } from '../../models/task.models';
import type { OutboxOp, TaskSnapshot } from '../db/offline-db.models';
import type { ConflictField, OfflineOpHandler, SuccessOutcome } from '../ops/offline-op-handler';
import { syncRequestContext } from '../sync-http-context';

export interface FakeNotePayload {
  text: string;
  rowVersion: string;
}

/**
 * TEST-ONLY handler proving that a new operation type needs no engine change (US-12.1/12.4).
 * Not registered anywhere in the app. Talks to HttpClient directly because there is no
 * TaskApiService method for it. A 'temp' entityRef maps to the server entity in the response.
 */
@Injectable()
export class FakeNoteHandler implements OfflineOpHandler<FakeNotePayload, TaskDetailDto> {
  readonly type = 'fakeNote';
  private readonly http = inject(HttpClient);

  send(op: OutboxOp<FakeNotePayload>): Promise<TaskDetailDto> {
    return firstValueFrom(
      this.http.put<TaskDetailDto>(
        `${API_BASE_URL}/tasks/${op.entityRef.id}/fake-note`,
        op.payload,
        { headers: { 'Idempotency-Key': op.idempotencyKey }, context: syncRequestContext() },
      ),
    );
  }

  applyOptimistic(op: OutboxOp<FakeNotePayload>, view: TaskSnapshot | null): TaskSnapshot {
    if (!view) throw new Error('fakeNote needs a cached task');
    const note = { id: -1, text: op.payload.text, createdAt: new Date(op.createdAt).toISOString() };
    return { ...view, notes: [...(view.notes ?? []), note] };
  }

  onSuccess(op: OutboxOp<FakeNotePayload>, result: TaskDetailDto): SuccessOutcome {
    if (op.entityRef.kind !== 'temp') return { server: result };
    return {
      server: result,
      idMapping: { from: op.entityRef, to: { kind: 'server', id: result.id } },
    };
  }

  describeConflict(op: OutboxOp<FakeNotePayload>, current: TaskDetailDto): ConflictField[] {
    const last = current.notes.at(-1);
    return [{ label: 'Note', mine: op.payload.text, server: last?.text ?? '(none)' }];
  }

  rebase(payload: FakeNotePayload, current: TaskDetailDto): FakeNotePayload {
    return { ...payload, rowVersion: current.rowVersion };
  }
}
