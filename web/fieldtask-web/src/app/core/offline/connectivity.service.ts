import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import type { Connectivity } from './connectivity';

/**
 * Browser connectivity (design 3.7): `navigator.onLine` at start, the window `online` / `offline`
 * events, plus the two reports from the sync engine. No probe endpoint (the API has no /health),
 * so "online" means "the browser says so and the last request did not fail at the network level".
 */
@Injectable({ providedIn: 'root' })
export class ConnectivityService implements Connectivity {
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly subject = new BehaviorSubject<boolean>(this.view?.navigator.onLine ?? true);

  readonly online = signal(this.subject.value);
  /** Replays the current value on subscribe, then emits only changes. */
  readonly online$ = this.subject.asObservable();

  constructor() {
    const view = this.view;
    if (!view) return;
    const goOnline = () => this.set(true);
    const goOffline = () => this.set(false);
    view.addEventListener('online', goOnline);
    view.addEventListener('offline', goOffline);
    inject(DestroyRef).onDestroy(() => {
      view.removeEventListener('online', goOnline);
      view.removeEventListener('offline', goOffline);
    });
  }

  reportNetworkFailure(): void {
    this.set(false);
  }

  reportSuccess(): void {
    this.set(true);
  }

  private set(value: boolean): void {
    if (this.subject.value === value) return;
    this.online.set(value);
    this.subject.next(value);
  }
}
