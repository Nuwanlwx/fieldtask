import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import Dexie from 'dexie';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { App } from './app';
import { AuthService } from './core/auth/auth.service';
import { OfflineSessionCoordinator } from './core/offline/offline-session.coordinator';
import { OFFLINE_ENABLED } from './core/offline/offline.config';
import { SyncService } from './core/offline/sync.service';
import { SyncEngineActions } from './features/sync/state/sync.actions';
import { initialSyncState } from './features/sync/state/sync.state';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideMockStore({ initialState: { sync: initialSyncState } }),
        { provide: SyncService, useValue: { start: vi.fn(), stop: vi.fn() } },
      ],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it('should render title and navigation', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('h1')?.textContent).toContain('FieldTask');
    const links = Array.from(compiled.querySelectorAll('nav a')).map((a) => a.textContent?.trim());
    expect(links).toEqual(['Tasks', 'Suggest Task (AI)', 'Dashboard']);
  });

  it('renders the offline banner live region, with text only while offline (US-14.1, 14.2)', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const region = el.querySelector('app-offline-banner [role="status"]');
    expect(region).not.toBeNull();
    expect(region?.textContent).not.toContain('Offline');

    TestBed.inject(MockStore).setState({ sync: { ...initialSyncState, online: false } });
    await fixture.whenStable();
    expect(el.querySelector('app-offline-banner [role="status"]')?.textContent).toContain(
      'Offline - showing cached data',
    );
  });

  it('hosts the failed-ops panel and the conflict dialog', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('app-failed-ops-panel')).not.toBeNull();
    expect(el.querySelector('app-conflict-dialog dialog')).not.toBeNull();
  });
});

describe('App logout flow (B13)', () => {
  const SESSION = { token: 't', username: 'u', role: 'Technician', userId: 52, technicianId: 1 };

  async function setup(
    options: { pending?: number; enabled?: boolean; stopThrows?: boolean } = {},
  ) {
    localStorage.clear();
    localStorage.setItem('fieldtask.auth', JSON.stringify(SESSION));
    const sync = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => {
        if (options.stopThrows) throw new Error('Not implemented (H1)');
      }),
    };
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideMockStore({
          initialState: { sync: { ...initialSyncState, pendingCount: options.pending ?? 0 } },
        }),
        { provide: OFFLINE_ENABLED, useValue: options.enabled ?? true },
        { provide: SyncService, useValue: sync },
      ],
    }).compileComponents();
    const coordinator = TestBed.inject(OfflineSessionCoordinator);
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    await coordinator.whenIdle();
    const dispatch = vi.spyOn(TestBed.inject(MockStore), 'dispatch');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const el = fixture.nativeElement as HTMLElement;
    const click = async (selector: string) => {
      (el.querySelector(selector) as HTMLButtonElement).click();
      await fixture.whenStable();
      await coordinator.whenIdle();
      await fixture.whenStable();
    };
    return { el, sync, dispatch, navigate, click, auth: TestBed.inject(AuthService) };
  }

  afterEach(async () => {
    await Dexie.delete('fieldtask-52');
    localStorage.clear();
  });

  const dialogOpen = (el: HTMLElement) =>
    el.querySelector('app-confirm-dialog dialog')?.hasAttribute('open');

  it('0 pending: no dialog; deletes the database, resets sync state, goes to /login', async () => {
    const t = await setup();
    expect(await Dexie.exists('fieldtask-52')).toBe(true);
    await t.click('.session button');
    expect(dialogOpen(t.el)).toBe(false);
    expect(await Dexie.exists('fieldtask-52')).toBe(false);
    expect(JSON.parse(localStorage.getItem('fieldtask.offline.dbs') ?? '{}')['52']).toBeUndefined();
    expect(t.auth.isLoggedIn()).toBe(false);
    expect(t.dispatch).toHaveBeenCalledWith(SyncEngineActions.reset());
    expect(t.navigate).toHaveBeenCalledWith(['/login']);
  });

  it('pending > 0: asks first with the count, and confirming logs out', async () => {
    const t = await setup({ pending: 3 });
    await t.click('.session button');
    expect(dialogOpen(t.el)).toBe(true);
    expect(t.el.querySelector('#confirm-message')?.textContent).toBe(
      '3 changes have not been synced and will be lost.',
    );
    expect(t.auth.isLoggedIn()).toBe(true);
    await t.click('app-confirm-dialog .confirm');
    expect(dialogOpen(t.el)).toBe(false);
    expect(await Dexie.exists('fieldtask-52')).toBe(false);
    expect(t.auth.isLoggedIn()).toBe(false);
    expect(t.navigate).toHaveBeenCalledWith(['/login']);
  });

  it('pending > 0: cancelling does nothing', async () => {
    const t = await setup({ pending: 2 });
    await t.click('.session button');
    await t.click('app-confirm-dialog .cancel');
    expect(dialogOpen(t.el)).toBe(false);
    expect(t.auth.isLoggedIn()).toBe(true);
    expect(await Dexie.exists('fieldtask-52')).toBe(true);
    expect(t.sync.stop).not.toHaveBeenCalled();
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.navigate).not.toHaveBeenCalled();
  });

  it('works offline: the confirm needs no network', async () => {
    const t = await setup({ pending: 1 });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await t.click('.session button');
    expect(t.el.querySelector('#confirm-message')?.textContent).toContain('1 change has');
    await t.click('app-confirm-dialog .confirm');
    expect(t.auth.isLoggedIn()).toBe(false);
  });

  it('completes while sync.stop throws (H1 stub)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = await setup({ stopThrows: true });
    await t.click('.session button');
    expect(t.sync.stop).toHaveBeenCalled();
    expect(await Dexie.exists('fieldtask-52')).toBe(false);
    expect(t.auth.isLoggedIn()).toBe(false);
    expect(t.navigate).toHaveBeenCalledWith(['/login']);
  });

  it('flag off: plain logout, no database work', async () => {
    const t = await setup({ enabled: false });
    await t.click('.session button');
    expect(t.sync.stop).not.toHaveBeenCalled();
    expect(t.auth.isLoggedIn()).toBe(false);
    expect(t.navigate).toHaveBeenCalledWith(['/login']);
  });
});
