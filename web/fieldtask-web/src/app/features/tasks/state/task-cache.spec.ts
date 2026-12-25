import { makeTask } from '../../../core/offline/testing/offline-fixtures';
import { overlayView, queryCached, taskKey, toDetail } from './task-cache';

describe('task-cache helpers', () => {
  it('builds the cache key of a server task', () => {
    expect(taskKey(12)).toBe('server:12');
  });

  describe('queryCached', () => {
    const views = [
      makeTask(1, { title: 'Fix Boiler', status: 'Open', createdAt: '2026-12-01T08:00:00Z' }),
      makeTask(2, { title: 'boiler service', status: 'Done', createdAt: '2026-12-03T08:00:00Z' }),
      makeTask(3, { title: 'Replace fan', status: 'Assigned', createdAt: '2026-12-03T08:00:00Z' }),
    ];
    const all = { status: null, search: '', page: 1, pageSize: 10 } as const;

    it('orders newest first with the id as tie-break, like the API', () => {
      expect(queryCached(views, all).items.map((t) => t.id)).toEqual([3, 2, 1]);
    });

    it('filters by status and by case-insensitive title contains', () => {
      expect(queryCached(views, { ...all, status: 'Done' }).items.map((t) => t.id)).toEqual([2]);
      const found = queryCached(views, { ...all, search: ' BOILER ' });
      expect(found.items.map((t) => t.id)).toEqual([2, 1]);
      expect(found.total).toBe(2);
    });

    it('pages in memory and reports the total before paging', () => {
      const second = queryCached(views, { ...all, page: 2, pageSize: 2 });
      expect(second.items.map((t) => t.id)).toEqual([1]);
      expect(second).toMatchObject({ total: 3, page: 2, pageSize: 2 });
    });

    it('drops notes from list items and does not mutate its input', () => {
      const withNotes = [{ ...views[0], notes: [{ id: 1, text: 'x', createdAt: 'now' }] }];
      expect(queryCached(withNotes, all).items[0]).not.toHaveProperty('notes');
      expect(withNotes[0].notes).toHaveLength(1);
    });
  });

  describe('overlayView', () => {
    it('takes the queued status and technician but keeps server rowVersion and notes', () => {
      const server = { ...makeTask(5, { status: 'Assigned', rowVersion: 'new' }), notes: [] };
      const view = makeTask(5, { status: 'Done', rowVersion: 'old', title: 'stale title' });
      const result = overlayView(server, view);
      expect(result).toMatchObject({ status: 'Done', rowVersion: 'new', title: 'Task 5' });
      expect(result.notes).toEqual([]);
    });
  });

  describe('toDetail', () => {
    it('gives a list-only view an empty notes array', () => {
      expect(toDetail(makeTask(5)).notes).toEqual([]);
    });
    it('keeps cached notes', () => {
      const notes = [{ id: 1, text: 'hi', createdAt: 'now' }];
      expect(toDetail({ ...makeTask(5), notes }).notes).toEqual(notes);
    });
  });
});
