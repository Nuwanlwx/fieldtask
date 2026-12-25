import { TestBed } from '@angular/core/testing';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { SyncPageActions } from '../../state/sync.actions';
import { initialSyncState, type SyncFailure } from '../../state/sync.state';
import { FailedOpsPanel } from './failed-ops-panel';

const failure: SyncFailure = {
  entityKey: 'server:12',
  opId: 'op-9',
  type: 'changeStatus',
  status: 403,
  detail: 'You may not change this task.',
  correlationId: 'corr-123',
};

async function setup(failed: SyncFailure[] = [failure]) {
  await TestBed.configureTestingModule({
    imports: [FailedOpsPanel],
    providers: [provideMockStore({ initialState: { sync: { ...initialSyncState, failed } } })],
  }).compileComponents();
  const fixture = TestBed.createComponent(FailedOpsPanel);
  await fixture.whenStable();
  const dispatch = vi.spyOn(TestBed.inject(MockStore), 'dispatch');
  const el = fixture.nativeElement as HTMLElement;
  const buttons = () => Array.from(el.querySelectorAll('button'));
  const click = async (text: string) => {
    buttons()
      .find((b) => b.textContent?.trim() === text)!
      .click();
    await fixture.whenStable();
  };
  return { fixture, el, dispatch, click, buttons };
}

describe('FailedOpsPanel', () => {
  it('renders nothing when no op failed', async () => {
    const { el } = await setup([]);
    expect(el.querySelector('section')).toBeNull();
  });

  it('shows reason, status and correlation id (US-8.6)', async () => {
    const { el } = await setup();
    expect(el.querySelector('section')?.getAttribute('aria-labelledby')).toBe('failed-ops-title');
    expect(el.textContent).toContain('Task #12');
    expect(el.textContent).toContain('You may not change this task.');
    expect(el.textContent).toContain('403');
    expect(el.querySelector('code')?.textContent).toBe('corr-123');
  });

  it('copes with a missing reason and correlation id', async () => {
    const { el } = await setup([{ ...failure, detail: null, correlationId: null }]);
    expect(el.textContent).toContain('The server did not give a reason.');
    expect(el.querySelector('code')).toBeNull();
  });

  it('renders the reason as text, not HTML', async () => {
    const { el } = await setup([{ ...failure, detail: '<b>boom</b>' }]);
    expect(el.querySelector('dd b')).toBeNull();
    expect(el.textContent).toContain('<b>boom</b>');
  });

  it('retry dispatches retryFailedRequested with the op id', async () => {
    const { dispatch, click } = await setup();
    await click('Retry');
    expect(dispatch).toHaveBeenCalledWith(SyncPageActions.retryFailedRequested({ opId: 'op-9' }));
  });

  it('discard asks for inline confirmation before dispatching (US-8.8)', async () => {
    const { el, dispatch, click, buttons } = await setup();
    await click('Discard');
    expect(dispatch).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Discard this change?');
    expect(buttons().map((b) => b.textContent?.trim())).toEqual(['Yes, discard', 'Cancel']);

    await click('Yes, discard');
    expect(dispatch).toHaveBeenCalledWith(SyncPageActions.discardFailedRequested({ opId: 'op-9' }));
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('cancel leaves the op alone and restores the buttons', async () => {
    const { dispatch, click, buttons } = await setup();
    await click('Discard');
    await click('Cancel');
    expect(dispatch).not.toHaveBeenCalled();
    expect(buttons().map((b) => b.textContent?.trim())).toEqual(['Retry', 'Discard']);
  });

  it('labels the buttons for the item they act on', async () => {
    const { buttons } = await setup();
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([
      'Retry the change for Task #12',
      'Discard the change for Task #12',
    ]);
  });

  it('lists every failed op, each with its own actions', async () => {
    const { el, dispatch, buttons } = await setup([
      failure,
      { ...failure, opId: 'op-10', entityKey: 'server:13' },
    ]);
    expect(el.querySelectorAll('li')).toHaveLength(2);
    buttons()[2].click();
    expect(dispatch).toHaveBeenCalledWith(SyncPageActions.retryFailedRequested({ opId: 'op-10' }));
  });
});
