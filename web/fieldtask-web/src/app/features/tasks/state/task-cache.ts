import type { PagedResult } from '../../../core/models/paged-result';
import type { TaskDetailDto, TaskListItemDto, TaskStatus } from '../../../core/models/task.models';
import { entityKey, type TaskSnapshot } from '../../../core/offline/db/offline-db.models';

/** Cache key of a server task ('server:12'). */
export function taskKey(id: number): string {
  return entityKey({ kind: 'server', id });
}

/**
 * Shows the user's queued intent on top of fresh server data (design 3.9 overlay). Only the
 * fields queued ops can change are taken from the view; everything else, including the server's
 * rowVersion (assign needs it) and notes, stays server truth. A new op type that changes another
 * field adds it here.
 */
export function overlayView<T extends TaskListItemDto | TaskDetailDto>(
  server: T,
  view: TaskSnapshot,
): T {
  return {
    ...server,
    status: view.status,
    technicianId: view.technicianId,
    technicianName: view.technicianName,
  };
}

/** The cached view as a detail page task. A list-only row has no notes yet. */
export function toDetail(view: TaskSnapshot): TaskDetailDto {
  const { notes, ...rest } = view;
  return { ...rest, notes: notes ?? [] };
}

function toTime(value: string): number {
  const time = Date.parse(value);
  return Number.isNaN(time) ? 0 : time;
}

/**
 * Same filters, order and paging as GET /tasks (status, case-insensitive title contains, newest
 * first with id as tie-break), applied in memory. O(n log n) for n cached tasks (a few hundred).
 */
export function queryCached(
  views: readonly TaskSnapshot[],
  query: { status: TaskStatus | null; search: string; page: number; pageSize: number },
): PagedResult<TaskListItemDto> {
  const needle = query.search.trim().toLowerCase();
  const matches = views
    .filter((v) => query.status === null || v.status === query.status)
    .filter((v) => needle === '' || v.title.toLowerCase().includes(needle))
    .sort((a, b) => toTime(b.createdAt) - toTime(a.createdAt) || b.id - a.id);
  const start = (query.page - 1) * query.pageSize;
  const items = matches.slice(start, start + query.pageSize).map(toListItem);
  return { items, total: matches.length, page: query.page, pageSize: query.pageSize };
}

function toListItem(view: TaskSnapshot): TaskListItemDto {
  const { notes: _notes, ...item } = view;
  return item;
}
