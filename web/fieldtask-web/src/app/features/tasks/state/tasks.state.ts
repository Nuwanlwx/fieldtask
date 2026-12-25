import { TaskListItemDto, TaskStatus } from '../../../core/models/task.models';

export interface TasksState {
  items: TaskListItemDto[];
  total: number;
  page: number;
  pageSize: number;
  status: TaskStatus | null;
  search: string;
  loading: boolean;
  error: string | null;
  // True while the rows on screen come from the offline cache (US-2.3, 2.6).
  fromCache: boolean;
  // Offline, nothing cached: show the explicit empty state instead of an error (US-2.5).
  offlineEmpty: boolean;
}

export const initialTasksState: TasksState = {
  items: [],
  total: 0,
  page: 1,
  pageSize: 10,
  status: null,
  search: '',
  loading: false,
  error: null,
  fromCache: false,
  offlineEmpty: false,
};
