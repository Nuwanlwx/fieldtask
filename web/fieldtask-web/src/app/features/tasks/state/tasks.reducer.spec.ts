import { PagedResult } from '../../../core/models/paged-result';
import { TaskListItemDto } from '../../../core/models/task.models';
import { makeTask } from '../../../core/offline/testing/offline-fixtures';
import { TasksApiActions, TasksPageActions } from './tasks.actions';
import { tasksFeature } from './tasks.reducer';
import { initialTasksState } from './tasks.state';

const reducer = tasksFeature.reducer;
const result = (items: TaskListItemDto[]): PagedResult<TaskListItemDto> => ({
  items,
  total: items.length,
  page: 1,
  pageSize: 10,
});

describe('tasks reducer (offline additions)', () => {
  it('shows cached rows, stops the spinner and marks the data as cached', () => {
    const loading = reducer(initialTasksState, TasksPageActions.opened());
    const state = reducer(
      loading,
      TasksApiActions.tasksLoadedFromCache({ result: result([makeTask(1)]) }),
    );
    expect(state).toMatchObject({ loading: false, error: null, fromCache: true, total: 1 });
    expect(state.items).toHaveLength(1);
  });

  it('network success replaces cached rows and clears fromCache', () => {
    const cached = reducer(
      initialTasksState,
      TasksApiActions.tasksLoadedFromCache({ result: result([makeTask(1)]) }),
    );
    const state = reducer(
      cached,
      TasksApiActions.tasksLoadedSuccess({ result: result([makeTask(2)]) }),
    );
    expect(state.fromCache).toBe(false);
    expect(state.items.map((t) => t.id)).toEqual([2]);
  });

  it('offline with nothing cached gives the explicit empty state, not an error (US-2.5)', () => {
    const loading = reducer(initialTasksState, TasksPageActions.opened());
    const state = reducer(loading, TasksApiActions.tasksUnavailableOffline());
    expect(state).toMatchObject({
      loading: false,
      error: null,
      items: [],
      total: 0,
      fromCache: true,
      offlineEmpty: true,
    });
  });

  it('a new load clears the offline empty state', () => {
    const empty = reducer(initialTasksState, TasksApiActions.tasksUnavailableOffline());
    expect(reducer(empty, TasksPageActions.opened()).offlineEmpty).toBe(false);
    expect(reducer(empty, TasksPageActions.pageChanged({ page: 2 })).offlineEmpty).toBe(false);
    expect(
      reducer(empty, TasksPageActions.filtersChanged({ status: null, search: '' })).offlineEmpty,
    ).toBe(false);
  });

  it('a plain failure still sets the error', () => {
    const state = reducer(initialTasksState, TasksApiActions.tasksLoadedFailure({ error: 'boom' }));
    expect(state.error).toBe('boom');
  });

  it('the assigned-refresh actions do not change the list', () => {
    expect(reducer(initialTasksState, TasksApiActions.assignedRefreshed({ count: 3 }))).toBe(
      initialTasksState,
    );
    expect(reducer(initialTasksState, TasksApiActions.assignedRefreshFailed())).toBe(
      initialTasksState,
    );
  });
});
