import { TaskStatus } from './task.models';

export type UserRole = 'Manager' | 'Technician';

const ALL: readonly TaskStatus[] = ['Open', 'Assigned', 'Done'];
const WORK_STATES: readonly TaskStatus[] = ['Assigned', 'Done'];

// Mirror of api/FieldTask.Api/Domain/TaskStatusTransitions.cs plus the ownership check in
// TaskService.ChangeStatusAsync (UX only; the server is the authority).
// - Technician: only on their own task, and only between Assigned and Done (same status is a
//   server-side no-op write, so it is listed).
// - Manager: any status, except Assigned on a task without a technician (server returns 422).
export function allowedTargets(
  current: TaskStatus,
  role: string | null,
  isMine: boolean,
  hasTechnician = true,
): TaskStatus[] {
  if (role === 'Manager') {
    return ALL.filter((target) => target !== 'Assigned' || hasTechnician);
  }
  if (role === 'Technician' && isMine && WORK_STATES.includes(current)) {
    return [...WORK_STATES];
  }
  return [];
}
