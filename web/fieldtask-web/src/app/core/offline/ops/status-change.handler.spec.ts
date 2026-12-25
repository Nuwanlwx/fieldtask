import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TaskDetailDto } from '../../models/task.models';
import { makeOp, makeTask } from '../testing/offline-fixtures';
import { runOfflineHandlerContract } from '../testing/offline-handler-contract';
import type { OutboxOp } from '../db/offline-db.models';
import { StatusChangeHandler, type StatusChangePayload } from './status-change.handler';

const detail = (rowVersion: string, over: Partial<TaskDetailDto> = {}): TaskDetailDto => ({
  ...makeTask(12, { rowVersion, ...over }),
  notes: [],
});

runOfflineHandlerContract('StatusChangeHandler', {
  handlerType: StatusChangeHandler,
  entityRef: { kind: 'server', id: 12 },
  payload: { status: 'Done', rowVersion: 'rv-12' },
  viewFixture: makeTask(12, { status: 'Assigned' }),
  successResponse: detail('rv-13', { status: 'Done' }),
  conflictCurrent: detail('rv-99', { status: 'Open', technicianId: null, technicianName: null }),
  expectRequest: { method: 'PUT', path: '/tasks/12/status' },
});

describe('StatusChangeHandler specifics', () => {
  let handler: StatusChangeHandler;
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting(), StatusChangeHandler],
    });
    handler = TestBed.inject(StatusChangeHandler);
  });
  const op = makeOp('op-1', 'server:12', {
    payload: { status: 'Done', rowVersion: 'rv-12' },
  }) as OutboxOp<StatusChangePayload>;

  it('applyOptimistic sets only the status', () => {
    const view = makeTask(12, { status: 'Assigned' });
    expect(handler.applyOptimistic(op, view)).toEqual({ ...view, status: 'Done' });
  });

  it('describeConflict shows mine vs server status and the server technician', () => {
    const current = detail('rv-99', { status: 'Assigned', technicianName: 'Ana' });
    expect(handler.describeConflict(op, current)).toEqual([
      { label: 'Status', mine: 'Done', server: 'Assigned' },
      { label: 'Technician', mine: '-', server: 'Ana' },
    ]);
  });

  it('describeConflict shows Unassigned when the server has no technician', () => {
    const current = detail('rv-99', { technicianName: null });
    expect(handler.describeConflict(op, current)[1].server).toBe('Unassigned');
  });
});
