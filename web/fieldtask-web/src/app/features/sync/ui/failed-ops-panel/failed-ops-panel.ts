import { Component, inject, signal } from '@angular/core';
import { Store } from '@ngrx/store';
import { SyncPageActions } from '../../state/sync.actions';
import { syncFeature } from '../../state/sync.reducer';
import { entityLabel } from '../entity-label';

/** Failed changes with the server's reason and actions (US-8.6, 8.8; Q4: retry or discard). */
@Component({
  selector: 'app-failed-ops-panel',
  styleUrl: './failed-ops-panel.scss',
  templateUrl: './failed-ops-panel.html',
})
export class FailedOpsPanel {
  private readonly store = inject(Store);

  protected readonly failed = this.store.selectSignal(syncFeature.selectFailed);
  /** Op id awaiting the inline "discard?" confirmation. */
  protected readonly confirmingId = signal<string | null>(null);

  protected readonly label = entityLabel;

  retry(opId: string): void {
    this.confirmingId.set(null);
    this.store.dispatch(SyncPageActions.retryFailedRequested({ opId }));
  }

  askDiscard(opId: string): void {
    this.confirmingId.set(opId);
  }

  cancelDiscard(): void {
    this.confirmingId.set(null);
  }

  confirmDiscard(opId: string): void {
    this.confirmingId.set(null);
    this.store.dispatch(SyncPageActions.discardFailedRequested({ opId }));
  }
}
