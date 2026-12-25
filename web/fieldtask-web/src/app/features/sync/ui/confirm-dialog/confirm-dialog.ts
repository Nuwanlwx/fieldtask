import {
  afterNextRender,
  Component,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  output,
  viewChild,
} from '@angular/core';

/**
 * Reusable modal confirm (native <dialog>). The parent owns the state: `open` shows it, and the
 * user's explicit choice comes back as `confirmed` / `cancelled`. Escape and the backdrop-less
 * native cancel count as "cancelled". Focus moves to the cancel button (the safe choice for a
 * destructive prompt) and returns to the previously focused element on close.
 */
@Component({
  selector: 'app-confirm-dialog',
  styleUrl: './confirm-dialog.scss',
  templateUrl: './confirm-dialog.html',
})
export class ConfirmDialog {
  private readonly injector = inject(Injector);

  readonly open = input(false);
  readonly heading = input.required<string>();
  readonly message = input.required<string>();
  readonly confirmLabel = input.required<string>();
  readonly cancelLabel = input('Cancel');

  readonly confirmed = output<void>();
  readonly cancelled = output<void>();

  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  private readonly cancelButton = viewChild<ElementRef<HTMLButtonElement>>('cancelButton');
  private returnFocusTo: HTMLElement | null = null;

  constructor() {
    effect(() => {
      const dialog = this.dialog().nativeElement;
      if (this.open()) this.show(dialog);
      else this.hide(dialog);
    });
  }

  protected onCancel(event: Event): void {
    // Keep the dialog under the parent's control: it closes when `open` turns false.
    event.preventDefault();
    this.cancelled.emit();
  }

  private show(dialog: HTMLDialogElement): void {
    if (dialog.open) return;
    const active = dialog.ownerDocument.activeElement;
    this.returnFocusTo = active instanceof HTMLElement ? active : null;
    // jsdom has no showModal; the fallback only matters for tests.
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    afterNextRender(() => this.cancelButton()?.nativeElement.focus(), { injector: this.injector });
  }

  private hide(dialog: HTMLDialogElement): void {
    if (!dialog.open) return;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
    const target = this.returnFocusTo;
    this.returnFocusTo = null;
    if (target?.isConnected) target.focus();
  }
}
