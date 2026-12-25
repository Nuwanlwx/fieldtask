import { createActionGroup, emptyProps, props } from '@ngrx/store';
import { TaskDetailDto, TaskStatus } from '../../../core/models/task.models';

export const TaskDetailPageActions = createActionGroup({
  source: 'Task Detail Page',
  events: {
    Opened: props<{ id: number }>(),
    // No payload: the effect reads the id already sitting in state, same
    // trick the tasks-list effect uses for its filters/page.
    'Reload Requested': emptyProps(),
    // Only the technicianId comes from the form — the effect pulls the
    // task's id and rowVersion out of the already-loaded task in state,
    // so the component never has to know what a RowVersion even is.
    'Assign Requested': props<{ technicianId: number }>(),
    // No payload, same reasoning as Reload Requested — the effect reads the id from state.
    'Delete Requested': emptyProps(),
    // Only the target status: the effect takes id and base rowVersion from the cached view.
    'Status Change Requested': props<{ status: TaskStatus }>(),
  },
});

export const TaskDetailApiActions = createActionGroup({
  source: 'Task Detail API',
  events: {
    'Task Loaded Success': props<{ task: TaskDetailDto }>(),
    // Cached copy shown first while the network call runs.
    'Task Loaded From Cache': props<{ task: TaskDetailDto }>(),
    'Task Not Available Offline': emptyProps(),
    // The op is durable in the outbox; task shows the optimistic status.
    'Status Change Queued': props<{ task: TaskDetailDto }>(),
    'Status Change Failure': props<{ error: string }>(),
    'Task Loaded Failure': props<{ error: string }>(),
    'Assign Success': props<{ task: TaskDetailDto }>(),
    'Assign Failure': props<{ error: string; conflict: boolean }>(),
    'Delete Success': emptyProps(),
    // null error means "already shown elsewhere" (a 403 surfaces via the global
    // notification banner, not this page's inline error).
    'Delete Failure': props<{ error: string | null }>(),
  },
});
