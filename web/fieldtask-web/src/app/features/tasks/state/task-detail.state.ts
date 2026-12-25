import { TaskDetailDto } from '../../../core/models/task.models';

export interface TaskDetailState {
  id: number | null;
  task: TaskDetailDto | null;
  loading: boolean;
  error: string | null;

  assigning: boolean;
  assignError: string | null;
  // 409 is distinct from a plain failure: the UI tells the user to reload and
  // retry, rather than just "something went wrong, try again".
  assignConflict: boolean;

  deleting: boolean;
  deleteError: string | null;

  // True while the task on screen comes from the offline cache (US-2.3).
  fromCache: boolean;
  // Offline and never cached: explicit state instead of a spinner or raw error (US-2.4).
  notAvailableOffline: boolean;

  statusChanging: boolean;
  statusError: string | null;
  // The last status change was saved to the outbox (it syncs in the background).
  statusQueued: boolean;
}

export const initialTaskDetailState: TaskDetailState = {
  id: null,
  task: null,
  loading: false,
  error: null,
  assigning: false,
  assignError: null,
  assignConflict: false,
  deleting: false,
  deleteError: null,
  fromCache: false,
  notAvailableOffline: false,
  statusChanging: false,
  statusError: null,
  statusQueued: false,
};
