import {
  afterNextRender,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  Injector,
  signal,
  viewChild,
} from '@angular/core';
import { Store } from '@ngrx/store';
import { SyncPageActions } from '../../state/sync.actions';
import { syncFeature } from '../../state/sync.reducer';
import { entityLabel } from '../entity-label';

/**
 * Modal "mine vs server" dialog for the first unresolved conflict (US-9.1, 9.7). Only the user's
 * explicit choice resolves it (US-9.6): Escape hides the dialog but never picks a side, and a
 * button brings it back. All values are rendered by interpolation (escaped), never as HTML.
 */
@Component({
  selector: 'app-conflict-dialog',
  styleUrl: './conflict-dialog.scss',
  templateUrl: './conflict-dialog.html',
})
export class ConflictDialog {
  private readonly store = inject(Store);
  private readonly injector = inject(Injector);

  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');

  protected readonly conflicts = this.store.selectSignal(syncFeature.selectConflicts);
  protected readonly current = computed(() => this.conflicts()[0] ?? null);
  protected readonly label = computed(() => {
    const current = this.current();
    return current ? entityLabel(current.entityKey) : '';
  });

  /** The op whose dialog the user hid with Escape ("decide later"). */
  protected readonly hiddenOpId = signal<string | null>(null);
  protected readonly isHidden = computed(() => {
    const current = this.current();
    return !!current && this.hiddenOpId() === current.opId;
  });

  private returnFocusTo: HTMLElement | null = null;

  constructor() {
    effect(() => {
      const shouldShow = this.current() !== null && !this.isHidden();
      const dialog = this.dialog().nativeElement;
      if (shouldShow) this.open(dialog);
      else this.close(dialog);
    });
  }

  keepMine(opId: string): void {
    this.store.dispatch(SyncPageActions.keepMineRequested({ opId }));
  }

  discardMine(opId: string): void {
    this.store.dispatch(SyncPageActions.discardMineRequested({ opId }));
  }

  protected onCancel(event: Event): void {
    // Escape must not resolve anything; hide the dialog and keep the conflict open.
    event.preventDefault();
    const current = this.current();
    if (current) this.hiddenOpId.set(current.opId);
  }

  protected review(): void {
    this.hiddenOpId.set(null);
  }

  private open(dialog: HTMLDialogElement): void {
    if (dialog.open) return;
    const active = dialog.ownerDocument.activeElement;
    this.returnFocusTo = active instanceof HTMLElement ? active : null;
    // jsdom has no showModal; the fallback only matters for tests.
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    // The content renders after this effect: focus the heading (not a button, so a stray Enter
    // cannot pick a side) once it exists.
    afterNextRender(() => this.heading()?.nativeElement.focus(), { injector: this.injector });
  }

  private close(dialog: HTMLDialogElement): void {
    if (!dialog.open) return;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
    const target = this.returnFocusTo;
    this.returnFocusTo = null;
    if (target?.isConnected) target.focus();
  }
}
