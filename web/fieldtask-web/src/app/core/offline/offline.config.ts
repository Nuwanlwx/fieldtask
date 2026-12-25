import { InjectionToken } from '@angular/core';
import { environment } from '../../../environments/environment';

export const OFFLINE_ENABLED = new InjectionToken<boolean>('OFFLINE_ENABLED', {
  providedIn: 'root',
  factory: () => environment.offline.enabled,
});

export const STALE_DB_PURGE_DAYS = new InjectionToken<number>('STALE_DB_PURGE_DAYS', {
  providedIn: 'root',
  factory: () => environment.offline.staleDbPurgeDays,
});
