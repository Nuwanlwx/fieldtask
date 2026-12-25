import { initialSyncState } from '../../sync/state/sync.state';
import {
  selectTaskDetailShowCachedBanner,
  selectTasksShowCachedBanner,
} from './cached-banner.selectors';
import { initialTaskDetailState } from './task-detail.state';
import { initialTasksState } from './tasks.state';

const state = (online: boolean, listCached: boolean, detailCached: boolean) => ({
  sync: { ...initialSyncState, online },
  tasks: { ...initialTasksState, fromCache: listCached },
  taskDetail: { ...initialTaskDetailState, fromCache: detailCached },
});

describe('cached data banner selectors', () => {
  it('is hidden when online and showing server data', () => {
    expect(selectTasksShowCachedBanner(state(true, false, false))).toBe(false);
    expect(selectTaskDetailShowCachedBanner(state(true, false, false))).toBe(false);
  });

  it('shows when the device is offline', () => {
    expect(selectTasksShowCachedBanner(state(false, false, false))).toBe(true);
    expect(selectTaskDetailShowCachedBanner(state(false, false, false))).toBe(true);
  });

  it('shows when the rows came from the cache even though the browser says online (US-2.6)', () => {
    expect(selectTasksShowCachedBanner(state(true, true, false))).toBe(true);
    expect(selectTaskDetailShowCachedBanner(state(true, false, true))).toBe(true);
  });

  it('list and detail do not influence each other', () => {
    expect(selectTasksShowCachedBanner(state(true, false, true))).toBe(false);
    expect(selectTaskDetailShowCachedBanner(state(true, true, false))).toBe(false);
  });
});
