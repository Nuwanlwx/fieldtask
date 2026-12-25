import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';
import { AuthService } from '../../../core/auth/auth.service';
import { TaskDetailDto } from '../../../core/models/task.models';
import { OFFLINE_ENABLED } from '../../../core/offline/offline.config';
import { initialSyncState } from '../../sync/state/sync.state';
import { TaskDetailPageActions } from '../state/task-detail.actions';
import { TaskDetailState, initialTaskDetailState } from '../state/task-detail.state';
import { TaskDetailPage } from './task-detail-page';

const task: TaskDetailDto = {
  id: 42,
  title: 'Fix boiler',
  status: 'Assigned',
  priority: 1,
  createdAt: '2026-12-01T08:00:00Z',
  technicianId: 7,
  technicianName: 'Tech',
  rowVersion: 'rv',
  notes: [],
};

interface Options {
  role?: string;
  technicianId?: number | null;
  enabled?: boolean;
  online?: boolean;
  detail?: Partial<TaskDetailState>;
  byEntity?: Record<string, 'pending' | 'failed' | 'conflict'>;
}

async function setup(options: Options = {}) {
  await TestBed.configureTestingModule({
    imports: [TaskDetailPage],
    providers: [
      provideRouter([]),
      provideMockStore({
        initialState: {
          taskDetail: { ...initialTaskDetailState, id: 42, task, ...options.detail },
          sync: {
            ...initialSyncState,
            online: options.online ?? true,
            byEntity: options.byEntity ?? {},
          },
        },
      }),
      { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: '42' })) } },
      { provide: OFFLINE_ENABLED, useValue: options.enabled ?? true },
      {
        provide: AuthService,
        useValue: {
          role: () => options.role ?? 'Technician',
          technicianId: () => (options.technicianId === undefined ? 7 : options.technicianId),
        },
      },
    ],
  }).compileComponents();

  const fixture: ComponentFixture<TaskDetailPage> = TestBed.createComponent(TaskDetailPage);
  const store = TestBed.inject(MockStore);
  const dispatch = vi.spyOn(store, 'dispatch');
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  const select = () => el.querySelector<HTMLSelectElement>('select[name="newStatus"]');
  return { fixture, store, dispatch, el, select };
}

describe('TaskDetailPage', () => {
  it('shows the sync indicator of this task in the header (US-10.1)', async () => {
    const { el } = await setup({ byEntity: { 'server:42': 'pending' } });
    expect(el.querySelector('h2 + app-sync-indicator .indicator')?.textContent).toContain(
      'Pending sync',
    );
  });

  it('shows no indicator when only another task has queued ops', async () => {
    const { el } = await setup({ byEntity: { 'server:7': 'failed' } });
    expect(el.querySelector('.indicator')).toBeNull();
  });

  it('should create', async () => {
    const { fixture } = await setup();
    expect(fixture.componentInstance).toBeTruthy();
  });

  describe('status control', () => {
    it('offers the allowed targets minus the current status, with a label (US-3.4)', async () => {
      const { el, select } = await setup();
      const options = [...select()!.options].map((o) => o.textContent!.trim());
      expect(options).toEqual(['Choose a status', 'Done']);
      expect(el.querySelector('label')?.textContent).toContain('New status');
    });

    it('a manager can pick any status other than the current one, Assigned only with a technician', async () => {
      const { select } = await setup({ role: 'Manager', technicianId: null });
      expect([...select()!.options].map((o) => o.value)).toEqual(['', 'Open', 'Done']);
    });

    it('a manager sees Open and Done but not Assigned on an unassigned task', async () => {
      const { select } = await setup({
        role: 'Manager',
        technicianId: null,
        detail: { task: { ...task, status: 'Open', technicianId: null, technicianName: null } },
      });
      expect([...select()!.options].map((o) => o.value)).toEqual(['', 'Done']);
    });

    it('is hidden for a technician who does not own the task', async () => {
      const { select } = await setup({ technicianId: 99 });
      expect(select()).toBeNull();
    });

    it('is hidden when the offline flag is off (no queue to write to)', async () => {
      const { select } = await setup({ enabled: false });
      expect(select()).toBeNull();
    });

    it('dispatches statusChangeRequested with the chosen status', async () => {
      const { fixture, dispatch, select, el } = await setup();
      const element = select()!;
      element.value = 'Done';
      element.dispatchEvent(new Event('change'));
      await fixture.whenStable();
      fixture.detectChanges();

      el.querySelector<HTMLButtonElement>('.status-form button[type="submit"]')!.click();
      expect(dispatch).toHaveBeenCalledWith(
        TaskDetailPageActions.statusChangeRequested({ status: 'Done' }),
      );
    });

    it('does not dispatch while no status is chosen', async () => {
      const { dispatch, el } = await setup();
      const button = el.querySelector<HTMLButtonElement>('.status-form button[type="submit"]')!;
      expect(button.disabled).toBe(true);
      expect(dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: TaskDetailPageActions.statusChangeRequested.type }),
      );
    });

    it('disables the control for a manager while offline and says why (Q14)', async () => {
      const { select, el } = await setup({ role: 'Manager', online: false });
      expect(select()!.disabled).toBe(true);
      expect(select()!.getAttribute('aria-describedby')).toBe('status-disabled-reason');
      expect(el.querySelector('#status-disabled-reason')?.textContent).toContain(
        'Managers can only change the status while online.',
      );
    });

    it('keeps the control enabled for a manager who is online and for a technician offline', async () => {
      const manager = await setup({ role: 'Manager', online: true });
      expect(manager.select()!.disabled).toBe(false);
      expect(manager.el.querySelector('#status-disabled-reason')).toBeNull();
      TestBed.resetTestingModule();
      const technician = await setup({ online: false });
      expect(technician.select()!.disabled).toBe(false);
    });

    it('shows a failure as an alert and a saved change as a status message', async () => {
      const failed = await setup({ detail: { statusError: 'Could not queue the change.' } });
      expect(failed.el.querySelector('[role="alert"]')?.textContent).toContain(
        'Could not queue the change.',
      );
      TestBed.resetTestingModule();
      const queued = await setup({ detail: { statusQueued: true } });
      expect(queued.el.querySelector('[role="status"]')?.textContent).toContain(
        'Status change saved',
      );
    });
  });

  describe('states', () => {
    it('shows the not-available-offline state instead of a spinner or error (US-2.4)', async () => {
      const { el } = await setup({
        detail: { task: null, notAvailableOffline: true, loading: false },
      });
      const section = el.querySelector('[role="status"]');
      expect(section?.textContent).toContain('Not available offline');
      expect(el.textContent).not.toContain('Loading');
      expect(el.querySelector('[role="alert"]')).toBeNull();
    });

    it('shows the loading state', async () => {
      const { el } = await setup({ detail: { task: null, loading: true } });
      expect(el.textContent).toContain('Loading');
    });

    it('shows the error state with a retry', async () => {
      const { el } = await setup({ detail: { task: null, error: 'Failed to load task.' } });
      expect(el.querySelector('[role="alert"]')?.textContent).toContain('Failed to load task.');
      expect(el.textContent).toContain('Retry');
    });
  });
});
