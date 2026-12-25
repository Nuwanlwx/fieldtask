# Offline 1b - H1 checklist (SyncService, human-owned)

Target: make these specs pass without editing them. Stub: `web/fieldtask-web/src/app/core/offline/sync.service.ts`.
Run: `npm test -- --watch=false` in `web/fieldtask-web` (or `npx ng test --include src/app/core/offline/sync-classify.spec.ts`).
B7 baseline: 166 pass, 140 fail (all `Not implemented (H1)`), 7 todo.

Suggested order (easy -> hard):
1. `sync-classify.spec.ts` (59): `classify` table, backoff (2 s doubling, 5 min cap, equal jitter), Retry-After (seconds, HTTP-date, max, not capped, invalid ignored).
2. `sync.service.spec.ts` (68), by requirement:
   - US-3 enqueue: durable pending op, optimistic view (server copy unchanged), online sends / offline doesn't, dependsOn chaining, rebase of dependents after success, restored after restart.
   - US-7 engine: one at a time in seq order; per-task blocking (failed/conflict/waiting retry, with and without dependsOn); waits for dependsOn; lock (not held = nothing sent, grant drains, revoke stops, other tab's changes drained by holder); unknown type -> failed "No handler for op type '<type>'"; in-flight persisted as pending, restart resends with same key.
   - US-8 responses: success removes op + updates cache; 408/5xx retry at nextAttemptAt, same key+body, delays 1500, 3000, 6000 ... 225000 (RANDOM 0.5); status 0 -> reportNetworkFailure, going online doesn't skip backoff; 503 doesn't block other tasks; 429 holds the whole queue; 401 pauses (through timers, syncNow, connectivity) and resume() continues with same keys; 400/403/404/422/418 failed with lastError; 409 conflict with current + fields + refreshed cache; stillTrying from attempt 10, never failed.
   - US-9/10/11, Q4: conflict persists across restart, never resent; pending indicator; pendingCount counts pending+failed+conflict; byEntity precedence conflict > failed > pending; retryFailed (pending, attempts 0, new key, chained op rebased); discardFailed (removes transitive chain, recomputes view, keeps other tasks).
3. `sync.extensibility.spec.ts` (3): mixed queue with FakeNoteHandler, IdMapping rewrites dependent entityRef.
4. Contract case 10 (5 x 2 handlers): success, 503 same key, 409, 400, 401.
5. `WebLocksSyncLock` in `sync-lock.ts` (navigator.locks; degraded unlocked mode if missing).

Notes from earlier tasks:
- After `putServerTask` / `replaceAssigned` for keys with ops, recompute `view = server` + fold `applyOptimistic` over remaining ops.
- Compute `replaceAssigned`'s `keepKeys` from the outbox.
- The interceptor rethrows sync 401/403 untouched; the engine owns pause/fail.
- `SyncLock` shape `acquire(name, onAcquired, onLost?) => release` is yours to change.
