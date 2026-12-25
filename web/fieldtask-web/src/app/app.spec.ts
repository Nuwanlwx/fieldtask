import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { App } from './app';
import { initialSyncState } from './features/sync/state/sync.state';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideMockStore({ initialState: { sync: initialSyncState } }),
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
