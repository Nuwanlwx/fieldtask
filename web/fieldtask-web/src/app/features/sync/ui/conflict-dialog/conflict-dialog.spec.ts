import { TestBed } from '@angular/core/testing';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { SyncPageActions } from '../../state/sync.actions';
import { initialSyncState, type SyncConflict } from '../../state/sync.state';
import { ConflictDialog } from './conflict-dialog';

const conflict: SyncConflict = {
  entityKey: 'server:12',
  opId: 'op-1',
  fields: [{ label: 'Status', mine: 'Done', server: 'Open' }],
};

async function setup(conflicts: SyncConflict[] = [conflict]) {
  await TestBed.configureTestingModule({
    imports: [ConflictDialog],
    providers: [provideMockStore({ initialState: { sync: { ...initialSyncState, conflicts } } })],
  }).compileComponents();
  const fixture = TestBed.createComponent(ConflictDialog);
  await fixture.whenStable();
  const store = TestBed.inject(MockStore);
  const dispatch = vi.spyOn(store, 'dispatch');
  const el = fixture.nativeElement as HTMLElement;
  const dialog = el.querySelector('dialog') as HTMLDialogElement;
  const setConflicts = async (next: SyncConflict[]) => {
    store.setState({ sync: { ...initialSyncState, conflicts: next } });
    await fixture.whenStable();
  };
  return { fixture, el, dialog, dispatch, setConflicts };
}

describe('ConflictDialog', () => {
  it('is closed with no conflicts', async () => {
    const { dialog, el } = await setup([]);
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(el.querySelector('table')).toBeNull();
  });

  it('opens for a conflict with a heading, labelling and the mine-vs-server table (US-9.1)', async () => {
    const { dialog } = await setup();
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(dialog.getAttribute('aria-labelledby')).toBe('conflict-title');
    expect(dialog.querySelector('#conflict-title')?.textContent).toContain('Task #12');
    const headers = Array.from(dialog.querySelectorAll('thead th')).map((th) =>
      th.textContent?.trim(),
    );
    expect(headers).toEqual(['Field', 'Mine', 'Server']);
    const cells = Array.from(dialog.querySelectorAll('tbody tr:first-child > *')).map((c) =>
      c.textContent?.trim(),
    );
    expect(cells).toEqual(['Status', 'Done', 'Open']);
  });

  it('moves focus into the dialog, onto the heading and not a button', async () => {
    const { dialog, fixture } = await setup();
    await fixture.whenStable();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.id).toBe('conflict-title');
  });

  it('renders values as text only, never as HTML (no innerHTML)', async () => {
    const evil = '<img src=x onerror="alert(1)"><b>x</b>';
    const { dialog } = await setup([
      { ...conflict, fields: [{ label: evil, mine: evil, server: evil }] },
    ]);
    expect(dialog.querySelector('img')).toBeNull();
    expect(dialog.querySelector('tbody b')).toBeNull();
    expect(dialog.querySelector('tbody td')?.textContent).toBe(evil);
  });

  it('has explicit accessible labels on both buttons (US-9.7)', async () => {
    const { dialog } = await setup();
    const keep = dialog.querySelector('button.keep') as HTMLButtonElement;
    const discard = dialog.querySelector('button.discard') as HTMLButtonElement;
    expect(keep.textContent?.trim()).toBe('Keep mine');
    expect(keep.getAttribute('aria-label')).toMatch(/^Keep mine: .*server version/);
    expect(discard.textContent?.trim()).toBe('Discard mine');
    expect(discard.getAttribute('aria-label')).toMatch(/^Discard mine: .*server version/);
    expect(dialog.querySelector('#keep-help')).not.toBeNull();
    expect(dialog.querySelector('#discard-help')).not.toBeNull();
  });

  it('dispatches keepMineRequested with the op id', async () => {
    const { dialog, dispatch } = await setup();
    (dialog.querySelector('button.keep') as HTMLButtonElement).click();
    expect(dispatch).toHaveBeenCalledWith(SyncPageActions.keepMineRequested({ opId: 'op-1' }));
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('dispatches discardMineRequested with the op id', async () => {
    const { dialog, dispatch } = await setup();
    (dialog.querySelector('button.discard') as HTMLButtonElement).click();
    expect(dispatch).toHaveBeenCalledWith(SyncPageActions.discardMineRequested({ opId: 'op-1' }));
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('shows the first conflict and mentions the others', async () => {
    const { dialog } = await setup([
      conflict,
      { ...conflict, entityKey: 'server:13', opId: 'op-2' },
    ]);
    expect(dialog.textContent).toContain('1 more conflict');
    expect(dialog.querySelector('#conflict-title')?.textContent).toContain('Task #12');
  });

  it('closes when the conflict is resolved and returns focus to the opener', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const { dialog, setConflicts } = await setup();
    expect(dialog.hasAttribute('open')).toBe(true);
    await setConflicts([]);
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('Escape hides the dialog without resolving; a button brings it back (US-9.6)', async () => {
    const { dialog, el, fixture, dispatch } = await setup();
    const cancel = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(cancel);
    await fixture.whenStable();
    expect(cancel.defaultPrevented).toBe(true);
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();

    (el.querySelector('.reopen button') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(el.querySelector('.reopen')).toBeNull();
  });
});
