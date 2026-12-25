import { createActionGroup, emptyProps, props } from '@ngrx/store';
import { PagedResult } from '../../../core/models/paged-result';
import { TaskListItemDto, TaskStatus } from '../../../core/models/task.models';

// Dispatched by the component in response to a user action or lifecycle event.
export const TasksPageActions = createActionGroup({
  source: 'Tasks Page',
  events: {
    Opened: emptyProps(),
    'Filters Changed': props<{ status: TaskStatus | null; search: string }>(),
    'Page Changed': props<{ page: number }>(),
  },
});

// Dispatched by the effect once the API call (or the offline cache) settles.
export const TasksApiActions = createActionGroup({
  source: 'Tasks API',
  events: {
    // Cached rows shown first while the network call is still running (US-2.3).
    'Tasks Loaded From Cache': props<{ result: PagedResult<TaskListItemDto> }>(),
    'Tasks Loaded Success': props<{ result: PagedResult<TaskListItemDto> }>(),
    'Tasks Loaded Failure': props<{ error: string }>(),
    // Network unreachable (status 0) and nothing cached: an explicit empty state, not an error (US-2.5).
    'Tasks Unavailable Offline': emptyProps(),
    // Technician's assigned set was re-fetched (all pages) and the cache replaced (US-2.6, 2.7).
    'Assigned Refreshed': props<{ count: number }>(),
    'Assigned Refresh Failed': emptyProps(),
  },
});
