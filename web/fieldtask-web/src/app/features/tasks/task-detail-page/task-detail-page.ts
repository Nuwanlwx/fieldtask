import { CommonModule } from '@angular/common';
import { Component, computed, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Store } from '@ngrx/store';
import { AuthService } from '../../../core/auth/auth.service';
import { allowedTargets } from '../../../core/models/status-transitions';
import { TaskStatus } from '../../../core/models/task.models';
import { OFFLINE_ENABLED } from '../../../core/offline/offline.config';
import { syncFeature } from '../../sync/state/sync.reducer';
import { SyncIndicator } from '../../sync/ui/sync-indicator/sync-indicator';
import { taskKey } from '../state/task-cache';
import { TaskDetailPageActions } from '../state/task-detail.actions';
import { taskDetailFeature } from '../state/task-detail.reducer';

@Component({
  imports: [CommonModule, FormsModule, RouterLink, SyncIndicator],
  selector: 'app-task-detail-page',
  styleUrl: './task-detail-page.scss',
  templateUrl: './task-detail-page.html',
})
export class TaskDetailPage {
  private readonly route = inject(ActivatedRoute);
  private readonly store = inject(Store);
  protected readonly auth = inject(AuthService);

  readonly task = this.store.selectSignal(taskDetailFeature.selectTask);
  readonly loading = this.store.selectSignal(taskDetailFeature.selectLoading);
  readonly error = this.store.selectSignal(taskDetailFeature.selectError);
  readonly assigning = this.store.selectSignal(taskDetailFeature.selectAssigning);
  readonly assignError = this.store.selectSignal(taskDetailFeature.selectAssignError);
  readonly assignConflict = this.store.selectSignal(taskDetailFeature.selectAssignConflict);
  readonly deleting = this.store.selectSignal(taskDetailFeature.selectDeleting);
  readonly deleteError = this.store.selectSignal(taskDetailFeature.selectDeleteError);

  readonly notAvailableOffline = this.store.selectSignal(
    taskDetailFeature.selectNotAvailableOffline,
  );
  readonly statusChanging = this.store.selectSignal(taskDetailFeature.selectStatusChanging);
  readonly statusError = this.store.selectSignal(taskDetailFeature.selectStatusError);
  readonly statusQueued = this.store.selectSignal(taskDetailFeature.selectStatusQueued);
  readonly online = this.store.selectSignal(syncFeature.selectOnline);

  // With the offline flag off there is no queue to put a change in (the engine is off too), and
  // there was never an online-only status control: the control stays hidden.
  readonly statusControlAvailable = inject(OFFLINE_ENABLED);

  // What the user may pick (UX only, the server decides): the transition rules for this role and
  // task, without the status it already has.
  readonly statusTargets = computed<TaskStatus[]>(() => {
    const task = this.task();
    if (!task || !this.statusControlAvailable) return [];
    const isMine = task.technicianId != null && task.technicianId === this.auth.technicianId();
    return allowedTargets(task.status, this.auth.role(), isMine, task.technicianId != null).filter(
      (target) => target !== task.status,
    );
  });

  // Q14: managers have no offline writes, so their control is disabled while offline.
  readonly statusDisabledReason = computed<string | null>(() =>
    this.auth.role() === 'Manager' && !this.online()
      ? 'Managers can only change the status while online.'
      : null,
  );

  protected readonly taskKey = taskKey;

  technicianId: number | null = null;
  newStatus: TaskStatus | '' = '';

  constructor() {
    // A subscription, not a one-off snapshot read: if the user navigates from
    // /tasks/3 straight to /tasks/7 (same route, different param), this still
    // fires again. A snapshot taken once in ngOnInit would not.
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      const id = Number(params.get('id'));
      this.store.dispatch(TaskDetailPageActions.opened({ id }));
    });
  }

  assign(): void {
    if (this.technicianId == null) return;
    this.store.dispatch(TaskDetailPageActions.assignRequested({ technicianId: this.technicianId }));
  }

  changeStatus(): void {
    if (!this.newStatus || this.statusDisabledReason() || this.statusChanging()) return;
    this.store.dispatch(TaskDetailPageActions.statusChangeRequested({ status: this.newStatus }));
    this.newStatus = '';
  }

  reload(): void {
    this.store.dispatch(TaskDetailPageActions.reloadRequested());
  }

  delete(): void {
    if (!confirm('Delete this task? This cannot be undone.')) return;
    this.store.dispatch(TaskDetailPageActions.deleteRequested());
  }
}
