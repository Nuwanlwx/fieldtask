import { Component, inject } from '@angular/core';
import { Store } from '@ngrx/store';
import { SyncPageActions } from '../../state/sync.actions';
import { syncFeature } from '../../state/sync.reducer';

/**
 * Connectivity and sync notices in one ARIA live region (US-14.1, 14.2). The region is always in
 * the DOM so screen readers announce text that appears later. Never reloads on its own (Q11).
 */
@Component({
  selector: 'app-offline-banner',
  styleUrl: './offline-banner.scss',
  templateUrl: './offline-banner.html',
})
export class OfflineBanner {
  private readonly store = inject(Store);

  // The offline text is driven by sync.online only. The tasks.fromCache flags (B10 selectors)
  // live in lazy feature slices that do not exist outside /tasks, so the shell cannot read them.
  protected readonly offline = this.store.selectSignal(syncFeature.selectShowCachedBanner);
  protected readonly paused = this.store.selectSignal(syncFeature.selectPaused);
  protected readonly stillTrying = this.store.selectSignal(syncFeature.selectStillTrying);
  protected readonly updateAvailable = this.store.selectSignal(syncFeature.selectUpdateAvailable);

  reload(): void {
    this.store.dispatch(SyncPageActions.reloadAppRequested());
  }
}
