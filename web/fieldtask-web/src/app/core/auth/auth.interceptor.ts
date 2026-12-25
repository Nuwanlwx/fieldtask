import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, throwError } from 'rxjs';
import { NotificationService } from '../notifications/notification.service';
import { SYNC_REQUEST } from '../offline/sync-http-context';
import { AuthService } from './auth.service';

export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const auth = inject(AuthService);
  const notifications = inject(NotificationService);
  const token = auth.getToken();

  const authReq = token ? req.clone({ setHeaders: { Authorization: `Bearer ${token}` } }) : req;

  return next(authReq).pipe(
    catchError((err: HttpErrorResponse) => {
      // Sync requests: the sync engine pauses itself on 401 and shows the reason for a 403 on the
      // failed operation, so the interceptor must not touch the session or toast.
      if (req.context.get(SYNC_REQUEST)) return throwError(() => err);

      // A 401 means the token is missing/expired/invalid - no refresh step here, so the only
      // recovery is logging in again. expireSession keeps offline data (unlike logout).
      if (err.status === 401) {
        auth.expireSession();
      } else if (err.status === 403) {
        // A valid, logged-in user whose role just isn't allowed to do this - a policy
        // rejection like this has no ProblemDetails body, so there's nothing to show
        // the user except a generic message.
        notifications.show("You don't have permission to do that.");
      }
      return throwError(() => err);
    }),
  );
};
