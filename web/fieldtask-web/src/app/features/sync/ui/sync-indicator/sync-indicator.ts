import { Component, computed, inject, input } from '@angular/core';
import { Store } from '@ngrx/store';
import type { EntityIndicator } from '../../../../core/offline/entity-indicator';
import { syncFeature } from '../../state/sync.reducer';

const VIEW: Record<EntityIndicator, { label: string; icon: string }> = {
  pending: { label: 'Pending sync', icon: '↻' },
  failed: { label: 'Sync failed', icon: '⚠' },
  conflict: { label: 'Conflict', icon: '⇄' },
};

/**
 * Generic state badge for one entity key (US-10.1-10.5). Text and an icon, never colour alone.
 * Knows nothing about operation types: the engine already reduced the ops to one indicator.
 */
@Component({
  selector: 'app-sync-indicator',
  styleUrl: './sync-indicator.scss',
  templateUrl: './sync-indicator.html',
})
export class SyncIndicator {
  private readonly store = inject(Store);
  private readonly byEntity = this.store.selectSignal(syncFeature.selectByEntity);

  readonly entityKey = input.required<string>();

  protected readonly view = computed(() => {
    const state = this.byEntity()[this.entityKey()];
    return state ? { state, ...VIEW[state] } : null;
  });
}
