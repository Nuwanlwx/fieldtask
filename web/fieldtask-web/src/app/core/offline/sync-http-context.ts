import { HttpContext, HttpContextToken } from '@angular/common/http';

// Marks requests sent by the sync engine so authInterceptor leaves the session and the 403 toast
// alone: the engine pauses itself on 401 and the failed operation shows the reason (design 3.5).
export const SYNC_REQUEST = new HttpContextToken<boolean>(() => false);

export function syncRequestContext(): HttpContext {
  return new HttpContext().set(SYNC_REQUEST, true);
}
