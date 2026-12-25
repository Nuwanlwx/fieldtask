import { DOCUMENT } from '@angular/common';
import { inject, Injectable } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import {
  EMPTY,
  Observable,
  catchError,
  concatMap,
  defer,
  distinctUntilChanged,
  map,
  tap,
} from 'rxjs';
import { CONNECTIVITY } from '../../../core/offline/connectivity';
import { NotificationService } from '../../../core/notifications/notification.service';
import { SyncService } from '../../../core/offline/sync.service';
import { ConnectivityActions, SyncEngineActions, SyncPageActions } from './sync.actions';

@Injectable()
export class SyncEffects {
  private readonly actions$ = inject(Actions);
  private readonly sync = inject(SyncService);
  private readonly connectivity = inject(CONNECTIVITY);
  private readonly notifications = inject(NotificationService);
  private readonly document = inject(DOCUMENT);

  // The effects must never break the app: a failing source (the H1 stub, a bug) is logged once
  // and the stream ends. The store keeps its last state.
  onlineChanged$ = createEffect(() =>
    defer(() => this.connectivity.online$).pipe(
      distinctUntilChanged(),
      map((online) => ConnectivityActions.onlineChanged({ online })),
      catchError((error) => {
        console.warn('[sync] connectivity stream stopped', error);
        return EMPTY;
      }),
    ),
  );

  snapshotChanged$ = createEffect(() =>
    defer(() => this.sync.snapshot$).pipe(
      map((snapshot) => SyncEngineActions.snapshotChanged({ snapshot })),
      catchError((error) => {
        console.warn('[sync] snapshot stream stopped', error);
        return EMPTY;
      }),
    ),
  );

  keepMine$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(SyncPageActions.keepMineRequested),
        concatMap(({ opId }) =>
          this.guarded(
            () => this.sync.resolveConflict(opId, 'keepMine'),
            'Could not keep your change. Try again.',
          ),
        ),
      ),
    { dispatch: false },
  );

  discardMine$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(SyncPageActions.discardMineRequested),
        concatMap(({ opId }) =>
          this.guarded(
            () => this.sync.resolveConflict(opId, 'discardMine'),
            'Could not discard your change. Try again.',
          ),
        ),
      ),
    { dispatch: false },
  );

  retryFailed$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(SyncPageActions.retryFailedRequested),
        concatMap(({ opId }) =>
          this.guarded(() => this.sync.retryFailed(opId), 'Could not retry the change. Try again.'),
        ),
      ),
    { dispatch: false },
  );

  discardFailed$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(SyncPageActions.discardFailedRequested),
        concatMap(({ opId }) =>
          this.guarded(
            () => this.sync.discardFailed(opId),
            'Could not discard the change. Try again.',
          ),
        ),
      ),
    { dispatch: false },
  );

  // Safe for the outbox: it is durable (design 3.11).
  reloadApp$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(SyncPageActions.reloadAppRequested),
        tap(() => this.document.defaultView?.location.reload()),
      ),
    { dispatch: false },
  );

  // concatMap (above) keeps user clicks in order; a failure becomes a notification, never an
  // error that would kill the effect. defer also catches a synchronous throw (the H1 stub).
  private guarded(call: () => Promise<void>, failureMessage: string): Observable<void> {
    return defer(call).pipe(
      catchError((error) => {
        console.warn('[sync] action failed', error);
        this.notifications.show(failureMessage);
        return EMPTY;
      }),
    );
  }
}
