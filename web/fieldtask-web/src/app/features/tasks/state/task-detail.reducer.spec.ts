import { TaskDetailDto } from '../../../core/models/task.models';
import { TaskDetailApiActions, TaskDetailPageActions } from './task-detail.actions';
import { taskDetailFeature } from './task-detail.reducer';
import { initialTaskDetailState } from './task-detail.state';

const reducer = taskDetailFeature.reducer;
const task: TaskDetailDto = {
  id: 12,
  title: 'Fix',
  status: 'Assigned',
  priority: 1,
  createdAt: '2026-12-01T08:00:00Z',
  technicianId: 7,
  technicianName: 'Tech',
  rowVersion: 'rv',
  notes: [],
};

describe('task detail reducer (offline additions)', () => {
  const opened = reducer(initialTaskDetailState, TaskDetailPageActions.opened({ id: 12 }));

  it('shows the cached task and marks it cached while the network call runs', () => {
    const state = reducer(opened, TaskDetailApiActions.taskLoadedFromCache({ task }));
    expect(state).toMatchObject({
      task,
      loading: false,
      fromCache: true,
      notAvailableOffline: false,
    });
  });

  it('network success clears fromCache', () => {
    const cached = reducer(opened, TaskDetailApiActions.taskLoadedFromCache({ task }));
    const state = reducer(cached, TaskDetailApiActions.taskLoadedSuccess({ task }));
    expect(state.fromCache).toBe(false);
  });

  it('offline and never cached sets notAvailableOffline, without an error (US-2.4)', () => {
    const state = reducer(opened, TaskDetailApiActions.taskNotAvailableOffline());
    expect(state).toMatchObject({
      task: null,
      loading: false,
      error: null,
      notAvailableOffline: true,
    });
  });

  it('reload clears notAvailableOffline and opening another task resets everything', () => {
    const unavailable = reducer(opened, TaskDetailApiActions.taskNotAvailableOffline());
    expect(reducer(unavailable, TaskDetailPageActions.reloadRequested())).toMatchObject({
      notAvailableOffline: false,
      loading: true,
    });
    expect(reducer(unavailable, TaskDetailPageActions.opened({ id: 3 })).notAvailableOffline).toBe(
      false,
    );
  });

  it('status change: requested -> queued shows the optimistic task', () => {
    const requested = reducer(
      opened,
      TaskDetailPageActions.statusChangeRequested({ status: 'Done' }),
    );
    expect(requested).toMatchObject({
      statusChanging: true,
      statusError: null,
      statusQueued: false,
    });
    const queued = reducer(
      requested,
      TaskDetailApiActions.statusChangeQueued({ task: { ...task, status: 'Done' } }),
    );
    expect(queued).toMatchObject({ statusChanging: false, statusQueued: true });
    expect(queued.task?.status).toBe('Done');
  });

  it('status change failure keeps the task and records the error', () => {
    const withTask = reducer(opened, TaskDetailApiActions.taskLoadedSuccess({ task }));
    const failed = reducer(
      reducer(withTask, TaskDetailPageActions.statusChangeRequested({ status: 'Done' })),
      TaskDetailApiActions.statusChangeFailure({ error: 'Could not queue the change.' }),
    );
    expect(failed).toMatchObject({
      statusChanging: false,
      statusQueued: false,
      statusError: 'Could not queue the change.',
    });
    expect(failed.task).toEqual(task);
  });
});
