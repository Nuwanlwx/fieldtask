import { signal } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import type { Connectivity } from '../connectivity';

/**
 * Test double for the ConnectivityService of design 3.7 (B9 creates the real one; make it
 * `implements` a shared interface then). `online` signal + `online$`, plus the two reports the
 * sync engine sends.
 */
export class FakeConnectivity implements Connectivity {
  readonly online = signal(true);
  private readonly subject = new BehaviorSubject<boolean>(true);
  readonly online$ = this.subject.asObservable();
  networkFailureReports = 0;
  successReports = 0;

  goOffline(): void {
    this.set(false);
  }

  goOnline(): void {
    this.set(true);
  }

  /** Engine saw a status-0 failure: browser is effectively offline. */
  reportNetworkFailure(): void {
    this.networkFailureReports++;
    this.goOffline();
  }

  /** Engine saw a 2xx: browser is effectively online. */
  reportSuccess(): void {
    this.successReports++;
    this.goOnline();
  }

  private set(value: boolean): void {
    this.online.set(value);
    this.subject.next(value);
  }
}
