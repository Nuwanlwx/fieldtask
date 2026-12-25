import { HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { EMPTY, catchError, concat, filter, from, map, of, switchMap, withLatestFrom } from 'rxjs';
import { AuthService } from '../../../core/auth/auth.service';
import type { PagedResult } from '../../../core/models/paged-result';
import type { TaskListItemDto, TaskStatus } from '../../../core/models/task.models';
import type { TaskSnapshot } from '../../../core/offline/db/offline-db.models';
import { OFFLINE_CACHE } from '../../../core/offline/offline-cache';
import { OFFLINE_ENABLED } from '../../../core/offline/offline.config';
import { OUTBOX } from '../../../core/offline/outbox';
import { TaskApiService } from '../../../core/task-api.service';
import { ConnectivityActions } from '../../sync/state/sync.actions';
import { syncFeature } from '../../sync/state/sync.reducer';
import { TasksApiActions, TasksPageActions } from './tasks.actions';
import { tasksFeature } from './tasks.reducer';
import { overlayView, queryCached, taskKey } from './task-cache';

interface ListQuery {
  page: number;
  pageSize: number;
  status: TaskStatus | null;
  search: string;
}

interface CachedRead {
  /** Every cached assigned task, before filters and paging. */
  views: TaskSnapshot[];
  result: PagedResult<TaskListItemDto>;
}

@Injectable()
export class TasksEffects {
  private readonly actions$ = inject(Actions);
  private readonly api = inject(TaskApiService);
  private readonly store = inject(Store);
  private readonly auth = inject(AuthService);
  private readonly offlineEnabled = inject(OFFLINE_ENABLED);
  private readonly cache = inject(OFFLINE_CACHE);
  private readonly outbox = inject(OUTBOX);

  // One effect drives every reload: the page opening, a filter change, or a page change.
  // withLatestFrom reads the (already-updated-by-the-reducer) filters/page from the store,
  // so this effect doesn't need to know the shape of each triggering action.
  // Offline mode on: the cached rows are emitted first, then the network result replaces them
  // (cache-then-network, design 3.9). Off: network only, exactly as before.
  loadTasks$ = createEffect(() =>
    this.actions$.pipe(
      ofType(
        TasksPageActions.opened,
        TasksPageActions.filtersChanged,
        TasksPageActions.pageChanged,
      ),
      withLatestFrom(
        this.store.select(tasksFeature.selectPage),
        this.store.select(tasksFeature.selectPageSize),
        this.store.select(tasksFeature.selectStatus),
        this.store.select(tasksFeature.selectSearch),
      ),
      switchMap(([, page, pageSize, status, search]) => {
        const query: ListQuery = { page, pageSize, status, search };
        if (!this.offlineEnabled) return this.fromNetwork(query, null);
        return from(this.readCache(query)).pipe(
          switchMap((cached) =>
            concat(
              // An empty cache emits nothing: the spinner stays until the network answers.
              cached.views.length > 0
                ? of(TasksApiActions.tasksLoadedFromCache({ result: cached.result }))
                : EMPTY,
              this.fromNetwork(query, cached),
            ),
          ),
        );
      }),
    ),
  );

  // Keeps the offline copy of "my tasks" complete: every page, replaced in one transaction, with
  // the tasks that still have queued ops kept as they are (US-2.1, 2.6, 2.7). Technicians only
  // (Q14), and only while online; a failure leaves the old cache untouched.
  assignedRefresh$ = createEffect(() =>
    this.actions$.pipe(
      ofType(TasksPageActions.opened, ConnectivityActions.onlineChanged),
      filter((action) => !('online' in action) || action.online),
      withLatestFrom(this.store.select(syncFeature.selectOnline)),
      filter(([, online]) => online && this.offlineEnabled && this.auth.technicianId() != null),
      switchMap(() =>
        this.api.getAllTasksForTechnician(this.auth.technicianId()!).pipe(
          switchMap((items) => from(this.replaceAssigned(items))),
          map((count) => TasksApiActions.assignedRefreshed({ count })),
          catchError((error) => {
            console.warn('[tasks] assigned refresh failed', error);
            return of(TasksApiActions.assignedRefreshFailed());
          }),
        ),
      ),
    ),
  );

  private fromNetwork(query: ListQuery, cached: CachedRead | null) {
    return this.api
      .getTasks({
        page: query.page,
        pageSize: query.pageSize,
        status: query.status ?? undefined,
        search: query.search || undefined,
      })
      .pipe(
        switchMap((result) => (this.offlineEnabled ? from(this.overlay(result)) : of(result))),
        map((result) => TasksApiActions.tasksLoadedSuccess({ result })),
        catchError((err: HttpErrorResponse) => {
          if (cached && err.status === 0) {
            // Unreachable: keep what the cache already put on screen (no error). With an empty
            // cache there is nothing to show, so say so explicitly (US-2.5).
            return cached.views.length === 0
              ? of(TasksApiActions.tasksUnavailableOffline())
              : EMPTY;
          }
          return of(this.failure(err));
        }),
      );
  }

  private failure(err: HttpErrorResponse) {
    return TasksApiActions.tasksLoadedFailure({
      error: err.error?.detail ?? 'Failed to load tasks.',
    });
  }

  private async readCache(query: ListQuery): Promise<CachedRead> {
    try {
      const views = await this.cache.listAssigned();
      return { views, result: queryCached(views, query) };
    } catch (error) {
      console.warn('[tasks] cache read failed', error);
      return {
        views: [],
        result: { items: [], total: 0, page: query.page, pageSize: query.pageSize },
      };
    }
  }

  /** Server rows win, except tasks with queued ops: those show the user's pending intent. */
  private async overlay(
    result: PagedResult<TaskListItemDto>,
  ): Promise<PagedResult<TaskListItemDto>> {
    try {
      const withOps = new Set((await this.outbox.all()).map((op) => op.entityKey));
      if (withOps.size === 0) return result;
      const items = await Promise.all(
        result.items.map(async (item) => {
          const key = taskKey(item.id);
          if (!withOps.has(key)) return item;
          const row = await this.cache.getTask(key);
          return row ? overlayView(item, row.view) : item;
        }),
      );
      return { ...result, items };
    } catch (error) {
      console.warn('[tasks] overlay failed', error);
      return result;
    }
  }

  private async replaceAssigned(items: TaskListItemDto[]): Promise<number> {
    const keepKeys = new Set((await this.outbox.all()).map((op) => op.entityKey));
    await this.cache.replaceAssigned(items, keepKeys);
    return items.length;
  }
}
