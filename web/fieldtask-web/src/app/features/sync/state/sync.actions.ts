import { createActionGroup, emptyProps, props } from '@ngrx/store';
import type { OutboxSnapshot } from '../../../core/offline/sync.service';

// Browser/engine connectivity, from ConnectivityService.online$.
export const ConnectivityActions = createActionGroup({
  source: 'Connectivity',
  events: {
    'Online Changed': props<{ online: boolean }>(),
  },
});

// What the engine publishes (SyncService.snapshot$) and the logout reset (US-11.5, B13 dispatches it).
export const SyncEngineActions = createActionGroup({
  source: 'Sync Engine',
  events: {
    'Snapshot Changed': props<{ snapshot: OutboxSnapshot }>(),
    Reset: emptyProps(),
  },
});

// Dispatched by the service worker integration (B12).
export const SwActions = createActionGroup({
  source: 'Service Worker',
  events: {
    'Update Available': emptyProps(),
  },
});

// User intent from the sync UI (B11).
export const SyncPageActions = createActionGroup({
  source: 'Sync Page',
  events: {
    'Keep Mine Requested': props<{ opId: string }>(),
    'Discard Mine Requested': props<{ opId: string }>(),
    'Retry Failed Requested': props<{ opId: string }>(),
    'Discard Failed Requested': props<{ opId: string }>(),
    'Reload App Requested': emptyProps(),
  },
});
