import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { makeTask } from '../../../core/offline/testing/offline-fixtures';
import { initialSyncState } from '../../sync/state/sync.state';
import { TasksPageActions } from '../state/tasks.actions';
import { TasksState, initialTasksState } from '../state/tasks.state';
import { TaskListPage } from './task-list-page';

async function setup(
  tasks: Partial<TasksState> = {},
  byEntity: Record<string, 'pending' | 'failed' | 'conflict'> = {},
) {
  await TestBed.configureTestingModule({
    imports: [TaskListPage],
    providers: [
      provideRouter([]),
      provideMockStore({
        initialState: {
          tasks: { ...initialTasksState, ...tasks },
          sync: { ...initialSyncState, byEntity },
        },
      }),
    ],
  }).compileComponents();

  // Spy before the first change detection: ngOnInit dispatches Opened once.
  const dispatch = vi.spyOn(TestBed.inject(MockStore), 'dispatch');
  const fixture: ComponentFixture<TaskListPage> = TestBed.createComponent(TaskListPage);
  await fixture.whenStable();
  return { fixture, dispatch, el: fixture.nativeElement as HTMLElement };
}

describe('TaskListPage', () => {
  it('should create', async () => {
    const { fixture } = await setup();
    expect(fixture.componentInstance).toBeTruthy();
    expect(fixture.componentInstance.items()).toEqual([]);
  });

  it('dispatches Opened on init', async () => {
    const { dispatch } = await setup();
    expect(dispatch).toHaveBeenCalledWith(TasksPageActions.opened());
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('shows a sync indicator on rows that have queued ops (US-10.1)', async () => {
    const { el } = await setup(
      { items: [makeTask(1), makeTask(2)], total: 2 },
      { 'server:2': 'conflict' },
    );
    const rows = el.querySelectorAll('tbody tr');
    expect(rows[0].querySelector('.indicator')).toBeNull();
    expect(rows[1].querySelector('.indicator')?.textContent).toContain('Conflict');
  });

  it('shows the rows (also when they came from the cache)', async () => {
    const { el } = await setup({ items: [makeTask(1)], total: 1, fromCache: true });
    expect(el.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(el.textContent).toContain('Task 1');
  });

  it('shows the no-match text when filters hide everything', async () => {
    const { el } = await setup();
    expect(el.textContent).toContain('No tasks match the current filters.');
  });

  it('shows the explicit offline empty state, not an error or a table (US-2.5)', async () => {
    const { el } = await setup({ offlineEmpty: true, fromCache: true });
    expect(el.querySelector('[role="status"]')?.textContent).toContain(
      'No tasks saved on this device',
    );
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(el.querySelector('table')).toBeNull();
  });

  it('shows loading and error states', async () => {
    expect((await setup({ loading: true })).el.textContent).toContain('Loading');
    TestBed.resetTestingModule();
    expect(
      (await setup({ error: 'Failed to load tasks.' })).el.querySelector('[role="alert"]')
        ?.textContent,
    ).toContain('Failed to load tasks.');
  });
});
