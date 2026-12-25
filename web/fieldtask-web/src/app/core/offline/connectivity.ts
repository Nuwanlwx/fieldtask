import { InjectionToken, type Signal } from '@angular/core';
import type { Observable } from 'rxjs';

/**
 * What the sync engine needs from connectivity tracking (design 3.7). ConnectivityService (B9)
 * implements it; tests use FakeConnectivity. Provide it under CONNECTIVITY.
 */
export interface Connectivity {
  /** Initial `navigator.onLine`, then the browser events and the reports below. */
  readonly online: Signal<boolean>;
  readonly online$: Observable<boolean>;
  /** The engine saw a status-0 failure: the browser is effectively offline. */
  reportNetworkFailure(): void;
  /** The engine saw a 2xx: the browser is effectively online. */
  reportSuccess(): void;
}

/** No default factory: provide-offline (B9) and the offline test bed provide it. */
export const CONNECTIVITY = new InjectionToken<Connectivity>('CONNECTIVITY');
