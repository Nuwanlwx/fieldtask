import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { initialSyncState } from '../../state/sync.state';
import { SyncIndicator } from './sync-indicator';

@Component({
  imports: [SyncIndicator],
  template: '<app-sync-indicator [entityKey]="key()" />',
})
class Host {
  key = signal('server:12');
}

async function setup(byEntity: Record<string, 'pending' | 'failed' | 'conflict'>) {
  await TestBed.configureTestingModule({
    imports: [Host],
    providers: [provideMockStore({ initialState: { sync: { ...initialSyncState, byEntity } } })],
  }).compileComponents();
  const fixture = TestBed.createComponent(Host);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  return { fixture, el, store: TestBed.inject(MockStore) };
}

describe('SyncIndicator', () => {
  it.each([
    ['pending', 'Pending sync'],
    ['failed', 'Sync failed'],
    ['conflict', 'Conflict'],
  ] as const)('shows %s as text and an icon, not colour alone (US-10.5)', async (state, text) => {
    const { el } = await setup({ 'server:12': state });
    const badge = el.querySelector('.indicator') as HTMLElement;
    expect(badge.textContent).toContain(text);
    expect(badge.classList).toContain(state);
    expect(badge.querySelector('.icon')?.getAttribute('aria-hidden')).toBe('true');
    expect(badge.querySelector('.icon')?.textContent?.trim()).not.toBe('');
  });

  it('shows nothing for an entity without queued ops, or for another entity', async () => {
    const { el } = await setup({ 'server:99': 'pending' });
    expect(el.querySelector('.indicator')).toBeNull();
  });

  it('follows the store: indicator disappears when the op is gone (US-10.4)', async () => {
    const { fixture, el, store } = await setup({ 'server:12': 'pending' });
    expect(el.querySelector('.indicator')).not.toBeNull();
    store.setState({ sync: { ...initialSyncState, byEntity: {} } });
    await fixture.whenStable();
    expect(el.querySelector('.indicator')).toBeNull();
  });

  it('follows the entityKey input', async () => {
    const { fixture, el } = await setup({ 'server:12': 'failed', 'server:13': 'conflict' });
    fixture.componentInstance.key.set('server:13');
    await fixture.whenStable();
    expect(el.querySelector('.indicator')?.textContent).toContain('Conflict');
  });

  it('is generic: any op type shows the same indicator (US-10.3)', async () => {
    // The state only carries the reduced indicator; there is no op type to branch on.
    const { el } = await setup({ 'server:12': 'pending' });
    expect(el.querySelector('.indicator')?.textContent).toContain('Pending sync');
  });
});
