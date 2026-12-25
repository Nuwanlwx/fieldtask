import { HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { Router } from '@angular/router';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import {
  EMPTY,
  catchError,
  concat,
  defer,
  concatMap,
  from,
  map,
  of,
  switchMap,
  tap,
  withLatestFrom,
} from 'rxjs';
import { AuthService } from '../../../core/auth/auth.service';
import type { TaskDetailDto, TaskStatus } from '../../../core/models/task.models';
import { NotificationService } from '../../../core/notifications/notification.service';
import { StorageFullError } from '../../../core/offline/db/offline-db.models';
import { OFFLINE_CACHE } from '../../../core/offline/offline-cache';
import { OFFLINE_ENABLED } from '../../../core/offline/offline.config';
import { OUTBOX } from '../../../core/offline/outbox';
import { SyncService } from '../../../core/offline/sync.service';
import { TaskApiService } from '../../../core/task-api.service';
import { syncFeature } from '../../sync/state/sync.reducer';
import { overlayView, taskKey, toDetail } from './task-cache';
import { TaskDetailApiActions, TaskDetailPageActions } from './task-detail.actions';
import { taskDetailFeature } from './task-detail.reducer';

@Injectable()
export class TaskDetailEffects {
  private readonly actions$ = inject(Actions);
  private readonly api = inject(TaskApiService);
  private readonly store = inject(Store);
  private readonly router = inject(Router);
  private readonly auth = inject(AuthService);
  private readonly offlineEnabled = inject(OFFLINE_ENABLED);
  private readonly cache = inject(OFFLINE_CACHE);
  private readonly outbox = inject(OUTBOX);
  private readonly sync = inject(SyncService);
  private readonly notifications = inject(NotificationService);

  // Opened and Reload Requested both just mean "(re)fetch the current id" —
  // reading it from state (set by the reducer on Opened) instead of the
  // action payload means Reload Requested doesn't need to carry one at all.
  // Offline mode on: the cached copy is emitted first, then the network result replaces it and
  // is written back to the cache (design 3.9). Off: network only, exactly as before.
  loadTask$ = createEffect(() =>
    this.actions$.pipe(
      ofType(TaskDetailPageActions.opened, TaskDetailPageActions.reloadRequested),
      withLatestFrom(this.store.select(taskDetailFeature.selectId)),
      switchMap(([, id]) => {
        if (id == null) return EMPTY;
        if (!this.offlineEnabled) return this.fromNetwork(id, false);
        return from(this.readCached(id)).pipe(
          switchMap((cached) =>
            concat(
              cached ? of(TaskDetailApiActions.taskLoadedFromCache({ task: cached })) : EMPTY,
              this.fromNetwork(id, cached !== null),
            ),
          ),
        );
      }),
    ),
  );

  // Online and offline take the same path (US-3.2): enqueue, then show the optimistic view the
  // engine wrote to the cache. The base rowVersion comes from that view, not from the server copy
  // on screen, so a second change chains on the first. The engine is the human-owned H1 piece;
  // until it lands enqueue throws and the user gets a notification, never a crash.
  changeStatus$ = createEffect(() =>
    this.actions$.pipe(
      ofType(TaskDetailPageActions.statusChangeRequested),
      withLatestFrom(
        this.store.select(taskDetailFeature.selectTask),
        this.store.select(syncFeature.selectOnline),
      ),
      concatMap(([{ status }, task, online]) => {
        if (!task) return EMPTY;
        if (!this.offlineEnabled) {
          return of(
            TaskDetailApiActions.statusChangeFailure({
              error: 'Changing the status is not available right now.',
            }),
          );
        }
        // Q14: managers get no offline writes. The page disables the control; this is the backstop.
        if (this.auth.role() === 'Manager' && !online) {
          return of(
            TaskDetailApiActions.statusChangeFailure({
              error: 'Managers can only change the status while online.',
            }),
          );
        }
        return defer(() => this.queueStatus(task, status)).pipe(
          map((updated) => TaskDetailApiActions.statusChangeQueued({ task: updated })),
          catchError((error) => {
            console.warn('[task-detail] status change not queued', error);
            const message =
              error instanceof StorageFullError
                ? 'Offline storage is full. The change was not saved.'
                : 'Could not queue the change. It was not saved.';
            this.notifications.show(message);
            return of(TaskDetailApiActions.statusChangeFailure({ error: message }));
          }),
        );
      }),
    ),
  );

  // The rowVersion that makes optimistic concurrency work comes from the task
  // already sitting in state — exactly what the user last saw on screen —
  // not from a fresh read, which would defeat the whole point of the check.
  assign$ = createEffect(() =>
    this.actions$.pipe(
      ofType(TaskDetailPageActions.assignRequested),
      withLatestFrom(this.store.select(taskDetailFeature.selectTask)),
      switchMap(([{ technicianId }, task]) => {
        if (!task) return EMPTY;
        return this.api.assignTask(task.id, { technicianId, rowVersion: task.rowVersion }).pipe(
          map((updated) => TaskDetailApiActions.assignSuccess({ task: updated })),
          catchError((err: HttpErrorResponse) =>
            of(
              TaskDetailApiActions.assignFailure({
                error: err.error?.detail ?? 'Failed to assign technician.',
                conflict: err.status === 409,
              }),
            ),
          ),
        );
      }),
    ),
  );

  delete$ = createEffect(() =>
    this.actions$.pipe(
      ofType(TaskDetailPageActions.deleteRequested),
      withLatestFrom(this.store.select(taskDetailFeature.selectId)),
      switchMap(([, id]) => {
        if (id == null) return EMPTY;
        return this.api.deleteTask(id).pipe(
          tap(() => this.router.navigate(['/tasks'])),
          map(() => TaskDetailApiActions.deleteSuccess()),
          catchError((err: HttpErrorResponse) =>
            of(
              TaskDetailApiActions.deleteFailure({
                // 403 is already shown as a global banner by the auth interceptor —
                // no need to duplicate it inline on the page too.
                error: err.status === 403 ? null : (err.error?.detail ?? 'Failed to delete task.'),
              }),
            ),
          ),
        );
      }),
    ),
  );

  private fromNetwork(id: number, hasCached: boolean) {
    return this.api.getTask(id).pipe(
      switchMap((task) => (this.offlineEnabled ? from(this.persistAndOverlay(task)) : of(task))),
      map((task) => TaskDetailApiActions.taskLoadedSuccess({ task })),
      catchError((err: HttpErrorResponse) => {
        if (this.offlineEnabled && err.status === 0) {
          // Unreachable: a cached copy is already on screen; otherwise say it is not available.
          return hasCached ? EMPTY : of(TaskDetailApiActions.taskNotAvailableOffline());
        }
        return of(
          TaskDetailApiActions.taskLoadedFailure({
            error: err.error?.detail ?? 'Failed to load task.',
          }),
        );
      }),
    );
  }

  private async readCached(id: number): Promise<TaskDetailDto | null> {
    try {
      const row = await this.cache.getTask(taskKey(id));
      return row ? toDetail(row.view) : null;
    } catch (error) {
      console.warn('[task-detail] cache read failed', error);
      return null;
    }
  }

  // Cache writes are best effort: a failure must not turn a good network answer into an error.
  private async persistAndOverlay(task: TaskDetailDto): Promise<TaskDetailDto> {
    try {
      const key = taskKey(task.id);
      await this.cache.putServerTask(task, { detail: true });
      if ((await this.outbox.forEntity(key)).length === 0) return task;
      const row = await this.cache.getTask(key);
      return row ? overlayView(task, row.view) : task;
    } catch (error) {
      console.warn('[task-detail] cache update failed', error);
      return task;
    }
  }

  private async queueStatus(task: TaskDetailDto, status: TaskStatus): Promise<TaskDetailDto> {
    const key = taskKey(task.id);
    const base = (await this.cache.getTask(key))?.view ?? task;
    await this.sync.enqueue(
      'changeStatus',
      { kind: 'server', id: task.id },
      { status, rowVersion: base.rowVersion },
    );
    const view = (await this.cache.getTask(key))?.view;
    return view ? overlayView(task, view) : { ...task, status };
  }
}
