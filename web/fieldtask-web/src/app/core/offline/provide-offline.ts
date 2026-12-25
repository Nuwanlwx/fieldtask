import type { Provider } from '@angular/core';
import { provideOfflineOpHandler } from './ops/offline-op-handler';
import { StatusChangeHandler } from './ops/status-change.handler';

/** Offline providers. B9/B12 add the sync engine, store and connectivity providers here. */
export function provideOffline(): Provider[] {
  return [provideOfflineOpHandler(StatusChangeHandler)];
}
