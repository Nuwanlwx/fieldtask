import { TestBed } from '@angular/core/testing';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { SyncPageActions } from '../../state/sync.actions';
import { initialSyncState, type SyncState } from '../../state/sync.state';
import { OfflineBanner } from './offline-banner';

async function setup(sync: Partial<SyncState> = {}) {
  await TestBed.configureTestingModule({
    imports: [OfflineBanner],
    providers: [provideMockStore({ initialState: { sync: { ...initialSyncState, ...sync } } })],
  }).compileComponents();
  const fixture = TestBed.createComponent(OfflineBanner);
  await fixture.whenStable();
  const store = TestBed.inject(MockStore);
  const dispatch = vi.spyOn(store, 'dispatch');
  const el = fixture.nativeElement as HTMLElement;
  const update = async (next: Partial<SyncState>) => {
    store.setState({ sync: { ...initialSyncState, ...next } });
    await fixture.whenStable();
  };
  return { fixture, el, dispatch, update };
}

describe('OfflineBanner', () => {
  it('renders an empty live region while online with nothing to say', async () => {
    const { el } = await setup();
    const region = el.querySelector('[role="status"]');
    expect(region).not.toBeNull();
    expect(region?.textContent?.trim()).toBe('');
  });

  it('shows the offline text and then removes it when back online, without reload (US-14.1)', async () => {
    const { el, update } = await setup({ online: false });
    expect(el.querySelector('[role="status"]')?.textContent).toContain(
      'Offline - showing cached data',
    );
    await update({ online: true });
    expect(el.textContent).not.toContain('Offline');
    expect(el.querySelector('[role="status"]')).not.toBeNull();
  });

  it('shows the paused notice (US-8.4)', async () => {
    const { el } = await setup({ paused: true });
    expect(el.textContent).toContain('Sync paused - log in again');
  });

  it('shows the still-trying notice (Q6)', async () => {
    const { el } = await setup({ stillTrying: true });
    expect(el.textContent).toContain('Still trying to sync');
  });

  it('offers a reload button for a new version and dispatches only on click (Q11)', async () => {
    const { el, dispatch } = await setup({ updateAvailable: true });
    expect(el.textContent).toContain('New version available -');
    expect(dispatch).not.toHaveBeenCalled();
    const button = el.querySelector('button') as HTMLButtonElement;
    expect(button.textContent?.trim()).toBe('Reload');
    button.click();
    expect(dispatch).toHaveBeenCalledWith(SyncPageActions.reloadAppRequested());
  });

  it('shows nothing extra when no flag is set', async () => {
    const { el } = await setup();
    expect(el.querySelector('button')).toBeNull();
    expect(el.querySelectorAll('p')).toHaveLength(0);
  });
});
