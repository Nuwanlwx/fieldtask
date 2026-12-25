import type { TaskDetailDto } from '../../models/task.models';
import { FakeNoteHandler } from './fake-note.handler';
import { runOfflineHandlerContract } from './offline-handler-contract';
import { makeTask } from './offline-fixtures';

const detail = (rowVersion: string): TaskDetailDto => ({
  ...makeTask(12, { rowVersion }),
  notes: [{ id: 1, text: 'on site', createdAt: '2026-12-01T09:00:00Z' }],
});

// The contract suite is handler-agnostic: it runs unchanged against this test-only handler.
runOfflineHandlerContract('FakeNoteHandler', {
  handlerType: FakeNoteHandler,
  entityRef: { kind: 'server', id: 12 },
  payload: { text: 'checked the filter', rowVersion: 'rv-12' },
  viewFixture: { ...makeTask(12), notes: [] },
  successResponse: detail('rv-13'),
  conflictCurrent: detail('rv-99'),
  expectRequest: { method: 'PUT', path: '/tasks/12/fake-note' },
  supportsTempEntity: true,
});
