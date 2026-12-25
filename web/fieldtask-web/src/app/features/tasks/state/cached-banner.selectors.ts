import { createSelector } from '@ngrx/store';
import { syncFeature } from '../../sync/state/sync.reducer';
import { taskDetailFeature } from './task-detail.reducer';
import { tasksFeature } from './tasks.reducer';

// The banner (B11) shows "showing cached data" when the device is offline (sync.online) or when
// the rows on screen came from the cache, e.g. the network call failed or has not answered yet
// (tasks.fromCache / taskDetail.fromCache, US-2.3, 2.6). These live with the tasks feature so
// the sync feature does not depend on it; the feature states exist once the route is loaded.
export const selectTasksShowCachedBanner = createSelector(
  syncFeature.selectShowCachedBanner,
  tasksFeature.selectFromCache,
  (offline, fromCache) => offline || fromCache,
);

export const selectTaskDetailShowCachedBanner = createSelector(
  syncFeature.selectShowCachedBanner,
  taskDetailFeature.selectFromCache,
  (offline, fromCache) => offline || fromCache,
);
