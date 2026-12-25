import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ConfirmDialog } from './confirm-dialog';

@Component({
  imports: [ConfirmDialog],
  template: `
    <button id="opener" type="button">opener</button>
    <app-confirm-dialog
      [open]="open()"
      heading="Log out?"
      message="3 changes have not been synced and will be lost."
      confirmLabel="Log out anyway"
      cancelLabel="Stay"
      (confirmed)="confirmed = confirmed + 1"
      (cancelled)="cancelled = cancelled + 1"
    />
  `,
})
class Host {
  readonly open = signal(false);
  confirmed = 0;
  cancelled = 0;
}

async function setup(open = true) {
  await TestBed.configureTestingModule({ imports: [Host] }).compileComponents();
  const fixture = TestBed.createComponent(Host);
  fixture.componentInstance.open.set(open);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  return { fixture, host: fixture.componentInstance, el, dialog: el.querySelector('dialog')! };
}

describe('ConfirmDialog', () => {
  it('is closed while open is false', async () => {
    const { dialog } = await setup(false);
    expect(dialog.hasAttribute('open')).toBe(false);
  });

  it('shows heading, message and explicit labels, labelled for assistive tech', async () => {
    const { dialog } = await setup();
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(dialog.getAttribute('aria-labelledby')).toBe('confirm-title');
    expect(dialog.getAttribute('aria-describedby')).toBe('confirm-message');
    expect(dialog.querySelector('#confirm-title')?.textContent).toBe('Log out?');
    expect(dialog.querySelector('#confirm-message')?.textContent).toContain('3 changes');
    const labels = Array.from(dialog.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(labels).toEqual(['Stay', 'Log out anyway']);
  });

  it('moves focus to the cancel button', async () => {
    const { dialog, fixture } = await setup();
    await fixture.whenStable();
    expect(document.activeElement).toBe(dialog.querySelector('.cancel'));
  });

  it('emits confirmed and cancelled from the buttons', async () => {
    const { dialog, host } = await setup();
    (dialog.querySelector('.confirm') as HTMLButtonElement).click();
    (dialog.querySelector('.cancel') as HTMLButtonElement).click();
    expect([host.confirmed, host.cancelled]).toEqual([1, 1]);
  });

  it('Escape (cancel event) emits cancelled and does not close by itself', async () => {
    const { dialog, host } = await setup();
    const event = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(host.cancelled).toBe(1);
    expect(dialog.hasAttribute('open')).toBe(true);
  });

  it('closes when open turns false', async () => {
    const { dialog, host, fixture } = await setup();
    host.open.set(false);
    await fixture.whenStable();
    expect(dialog.hasAttribute('open')).toBe(false);
  });
});
