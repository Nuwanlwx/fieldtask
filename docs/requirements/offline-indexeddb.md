# Offline mode for technicians (IndexedDB) - slice 1 of 3: foundation

Status: Draft for human review. Branch: `feature/offline-indexeddb`.

## Goal
Field Technicians often lose connectivity. Slice 1 lets a Technician open the app, see their assigned tasks and change a
task's status while offline, and have the change synced safely when connectivity returns. It builds the offline
FOUNDATION (PWA shell, per-user IndexedDB, read cache, outbox, sync engine, conflict UI, idempotent backend writes) so that
slice 2 (offline create) and slice 3 (offline assign + add note) only need a handler, an endpoint and contract tests, with
no change to the sync engine. Nothing beyond those planned operations is generalised (no generic sync framework).

## Current behaviour (code facts this feature builds on)
- There is NO endpoint to change a task's status today. Status only changes in `AssignTaskAsync`, which forces
  `Status = Assigned` (`Services/TaskService.cs:101-102`). `Done` can currently never be set via the API.
- `TaskStatusEnum` is `Open=1, Assigned=2, Done=3` (`Domain/Enums/TaskStatusEnum.cs:3-8`). Roles are plain strings on
  `User.Role`; seeded: alice=Manager, bruno=Technician, chidi=Technician (`Data/DbSeeder.cs:17-19`).
- There is NO mapping from a logged-in `User` to a `Technician`. `User` has only Id/Username/PasswordHash/Role
  (`Domain/Entities/User.cs:5-8`); `Technician` has only Id/Name/Skill (`Domain/Entities/Technician.cs:5-7`). Seeded
  technicians are "Alice Chen", "Bruno Silva", "Chidi Okafor" (`DbSeeder.cs:36-38`), which only match users by first name.
- The JWT carries only `Name` and `Role` claims, no user id (`Services/JwtTokenService.cs:15-19`); lifetime 8 hours
  (`:28`), no refresh. `LoginResultDto` is `(Token, Username, Role)` (`Dtos/AuthDtos.cs:4`), so the SPA does not know a user id.
- `GET /api/v1/tasks` accepts only `page, pageSize, status, search`; there is no technician filter, and `pageSize` above 100
  silently becomes 10 (`Controllers/TasksController.cs:18-27`, `Services/TaskService.cs:14-46`). The list DTO does include
  `TechnicianId`/`TechnicianName` (`Dtos/TaskDtos.cs:8-15`) but NOT `RowVersion`.
- `RowVersion` is only in `TaskDetailDto` (`Dtos/TaskDtos.cs:26`). Optimistic concurrency is implemented for assign only:
  `OriginalValue = dto.RowVersion`, `DbUpdateConcurrencyException` -> `AssignOutcome.ConcurrencyConflict` -> inline 409
  ProblemDetails (`TaskService.cs:116-126`, `TasksController.cs:72-76`).
- Only `DELETE` is role-restricted (`ManagerOnly`, `TasksController.cs:84`; policy `Program.cs:79-80`). Every other task
  endpoint, including assign, is open to any authenticated user. GET by id returns any task to any user (`TasksController.cs:30-39`).
- 404 bodies are built via `TaskNotFound` (`TasksController.cs:109-113`); CORS exposes `Retry-After` and the correlation id
  header (`Program.cs:39`); rate limiter runs after auth (`Program.cs:100`).
- SPA: `AuthService` keeps `{token, username, role}` in `localStorage` key `fieldtask.auth`; `logout()` clears the signal and
  key (`core/auth/auth.service.ts:7,33-36`). `authInterceptor` on any 401 logs out and redirects to `/login`
  (`core/auth/auth.interceptor.ts:20-22`) - this conflicts with decision 6 (401 = pause, keep queue) and must change for sync
  traffic. 403 shows a global "no permission" message (`:23-28`).
- SPA data flow: pages -> NgRx effects -> `TaskApiService` (`core/task-api.service.ts`). Task list effect calls `getTasks`
  (`features/tasks/state/tasks.effects.ts:19-37`); detail effects call `getTask`, `assignTask` (409 -> `conflict: true`),
  `deleteTask` (`features/tasks/state/task-detail.effects.ts:21-82`). `app.config.ts` registers store, effects, HTTP
  interceptors and no service worker (`app.config.ts:11-20`). `src/environments/environment.ts` and `environment.production.ts`
  exist (swapped via `fileReplacements`, `angular.json:51-54`).

## Fixed decisions (agreed with the human; recorded as requirements)
1. PWA service worker (`@angular/pwa`) so the app shell loads offline. Feature flag `offline.enabled` (environment config) is a kill switch.
2. Dexie.js IndexedDB database per user, named `fieldtask-<userId>`, deleted on logout. Schema version upgrade must be tested.
3. Read cache: all tasks assigned to the logged-in user plus any task detail they open. Offline, cached data is shown with an "offline / showing cached data" banner.
4. Outbox (queued writes) with fields supporting later slices: `entityRef` (server id or temporary client id) and `dependsOn` (another op's id).
5. Sync engine with a handler registry (one handler per op type), a temp-id remapping hook, an op blocked by conflict/failure blocks only later ops for the SAME task, and only one browser tab syncs at a time.
6. Sync response rules: 2xx -> remove op, update cache with server result; network error (status 0)/5xx/408/429 -> retry with exponential backoff + jitter, honouring `Retry-After`; 401 -> pause sync, ask user to log in again, keep the queue; 400/403/404 -> mark failed and show the user; 409 -> conflict.
7. Conflicts: show "mine vs server"; user chooses "keep mine" (resend with the server's new rowVersion) or "discard mine". Never silent last-write-wins.
8. Generic pending / failed / conflict indicators per task, driven by outbox state.
9. Backend: `Idempotency-Key` header on write endpoints via a reusable `[Idempotent]` filter and a key table, unique `(UserId, Key)`, storing request hash and response. Same key + same body -> replay stored response; same key + different body -> 422; keys expire. New EF migration.
10. Backend: shared helper mapping a concurrency-conflict outcome to a 409 ProblemDetails.
11. First and ONLY offline op in this slice: change task status via NEW `PUT /tasks/{id}/status` with `rowVersion` (409 on conflict) and `[Idempotent]`.
12. NgRx `sync` feature state: `online`, `pendingCount`, `conflicts`, `paused`.
13. Extensibility: a fake second handler can be registered and run end to end with no change to the sync engine (`sync.service.ts`).
14. AI `/tasks/suggest` stays online-only; its human-confirm gate is unchanged.

## Scope
In scope: decisions 1-14 above; offline read of cached tasks; offline status change; sync, retry, conflict UI; indicators;
backend status endpoint, idempotency filter/table/migration, 409 helper; tests per the acceptance criteria.

Out of scope (slice 1): offline create or any real use of temporary ids (slice 2); offline assign and add note (slice 3);
Background Sync API; encryption at rest; offline AI; offline delete; a generic sync framework beyond the planned ops.

Later: slices 2 and 3 add handlers + endpoints (+ `[Idempotent]` on them) + contract tests only.

## User stories
Priorities use MoSCoW. Test type: [xUnit] backend with `FakeClock`; [Vitest] frontend with `fake-indexeddb`; [Manual]
DevTools offline check where automation is impractical.

### US-1 App shell loads offline (Must)
As a Technician, I want the app to open with no connectivity, so that I can work in areas without signal.
1. Given the app was loaded online once and `offline.enabled` is true, When I go offline (DevTools) and reload, Then the shell renders and no browser "offline" error page appears. [Manual]
2. Given `offline.enabled` is false, When the app starts, Then no service worker is registered and no IndexedDB database is opened or written. [Vitest]
3. Given a service worker is active and `offline.enabled` is later set false in a new build, When the new build loads, Then the old service worker is unregistered and the app behaves as online-only. [Manual]
4. Given the service worker caches static assets, When I call any `/api/v1/...` endpoint, Then API responses are not cached by the service worker (data comes only from the IndexedDB cache). [Manual: ngsw config review + DevTools]
5. Given the app shell is cached offline, When I am not logged in, Then I am routed to `/login` and cannot see any task data. [Vitest]

### US-2 View assigned tasks offline (Must)
As a Technician, I want my assigned tasks and any task I opened to be available offline, so that I can read job details in the field.
1. Given I am logged in online, When the task list loads, Then every task assigned to me is written to my user's Dexie database (see Open question 1 for how "mine" is determined). [Vitest]
2. Given I open a task detail online, When it loads, Then the detail (including notes and rowVersion) is cached, even if the task is not assigned to me. [Vitest]
3. Given I am offline, When I open the task list, Then cached tasks are shown, with the "offline / showing cached data" banner visible. [Vitest]
4. Given I am offline and a task detail is cached, When I open it, Then the cached detail is shown with the banner; Given it is not cached, Then an empty/"not available offline" state is shown instead of a spinner or raw error. [Vitest]
5. Given the cache is empty and I am offline, When I open the list, Then an explicit empty state is shown (not an error). [Vitest]
6. Given I come back online, When the next load succeeds, Then the banner disappears and the cache is refreshed with server data, replacing stale rows (tasks no longer assigned to me are removed from the "assigned" set unless they have outbox ops). [Vitest]
7. Given the server list is paged (max 100 per page), When I load my assigned tasks, Then all pages are fetched and cached, not only the first. [Vitest]

### US-3 Change task status while offline (Must)
As a Technician, I want to change a task's status offline, so that I can record progress without signal.
1. Given I am offline and a cached task exists, When I choose a new status, Then an outbox op `changeStatus` with `entityRef` = task id, the new status, the cached rowVersion and a generated idempotency key is stored, and the UI shows the new status optimistically with a "pending" indicator. [Vitest]
2. Given I am online, When I change status, Then the same outbox path is used and sync runs immediately (one code path for online and offline). [Vitest]
3. Given a task has a pending status change, When I change status again, Then a second op is queued after the first (ordered, `dependsOn` the first for the same task) and the UI shows the latest status. [Vitest]
4. Given the transition or role is not allowed (see Open questions 2 and 3), When I try it, Then the UI blocks it before queuing. [Vitest; rule pending answers]
5. Given the page is closed or the browser restarts with queued ops, When I reopen the app (still logged in as the same user), Then the queue and pending indicators are restored from IndexedDB. [Vitest]

### US-4 Status endpoint (Must)
As a Technician or Manager, I want a status endpoint that detects concurrent edits, so that offline changes never silently overwrite someone else's work.
1. Given a valid request `PUT /api/v1/tasks/{id}/status` with `{status, rowVersion}` and current rowVersion, When called by an authorised user, Then 200 with the updated `TaskDetailDto` (new rowVersion). [xUnit]
2. Given a stale rowVersion, When called, Then 409 ProblemDetails with `correlationId`, produced by the shared concurrency helper (decision 10), and the task is unchanged. [xUnit]
3. Given an unknown task id, When called, Then 404 ProblemDetails via the existing "Task not found" shape. [xUnit]
4. Given a missing/malformed `rowVersion` or an undefined status value, When called, Then 400 ProblemDetails. [xUnit]
5. Given no/invalid JWT, When called, Then 401. Given a role/ownership rule is decided (Open question 2) and violated, Then 403. [xUnit]
6. Given the controller, When reviewed, Then it stays thin: calls a service method returning an outcome enum (in the style of `AssignOutcome`), no exceptions for control flow, time from `IClock`. [Code review]
7. Given a no-op change (same status) and a current rowVersion, When called, Then the concurrency check still runs (mirror the forced-modified approach used by assign, `TaskService.cs:104-116`) so a stale write is not silently accepted. [xUnit]

### US-5 Idempotent writes (Must)
As a Technician on a flaky network, I want a retried request not to be applied twice, so that resends after a timeout are safe.
1. Given `[Idempotent]` is on the status endpoint, When a request lacks an `Idempotency-Key` header, Then 400 ProblemDetails (assumption: key required on idempotent endpoints; see Open question 8). [xUnit]
2. Given a first request with key K and body B, When it succeeds, Then the response (status + body) and a hash of B are stored under `(UserId, K)`. [xUnit]
3. Given the same user, key K and same body B, When sent again, Then the stored response is replayed (same status/body), the task is not modified again, and no second row version bump occurs. [xUnit]
4. Given key K already used with a different body, When sent, Then 422 ProblemDetails. [xUnit]
5. Given the same key K used by a different user, When sent, Then it is treated as a new key (uniqueness is per `(UserId, Key)`); one user can never receive another user's stored response. [xUnit]
6. Given a stored key older than the retention period (using `FakeClock`), When the same key is sent, Then it is treated as new (expired). Retention value: Open question 7. [xUnit]
7. Given concurrent identical requests with key K, When both arrive, Then exactly one executes; the unique `(UserId, Key)` index guarantees this. [xUnit]
8. Given the filter is reusable, When it is applied to another endpoint, Then no change to the filter is needed (slices 2-3 only add the attribute). [Code review]
9. Given the model change, When the change is delivered, Then a new EF migration for the key table is included (author only; applying it to a real DB needs human approval per CLAUDE.md). [Code review]
10. Given a 5xx/unhandled failure on first execution, When the client retries with the same key, Then it is executed again (failed attempts are not stored as replayable). Assumption - confirm in Open question 9. [xUnit]

### US-6 Per-user local database and logout (Must)
As a Technician sharing a device, I want my cached data isolated and removed when I log out, so that others cannot see it.
1. Given user U logs in, When the cache is first used, Then the database `fieldtask-<userId>` is created. [Vitest]
2. Given user U logs out, When logout completes, Then `fieldtask-<userId>` is deleted (including the outbox) and the session in `localStorage` is cleared. [Vitest]
3. Given user B logs in on a device that has user A's database (e.g. A's token expired offline), When B uses the app, Then B only reads/writes `fieldtask-<B id>` and can never read A's data. [Vitest]
4. Given the database schema version is bumped, When an existing v1 database with data opens, Then the upgrade runs, existing tasks and outbox ops survive, and new stores/indexes exist. [Vitest with fake-indexeddb]
5. Given logout while ops are still queued, When I choose to log out, Then I am warned that unsynced changes will be lost (Open question 5 for the default) before the database is deleted. [Vitest]
6. Given the SPA needs a user id for the database name, When login completes, Then a stable user id is available to the client (currently NOT exposed; see Open question 1). [Vitest / xUnit]

### US-7 Sync engine, ordering and single-tab (Must)
As a Technician, I want queued changes to sync automatically and in the right order, so that I do not have to resubmit work.
1. Given queued ops and connectivity returns (`online` event or successful probe), When sync starts, Then ops are sent via the registered handler for their op type, in creation order. [Vitest]
2. Given an op for task T is failed or in conflict, When sync runs, Then later ops for T are not sent, but ops for other tasks are still sent. [Vitest]
3. Given an op has `dependsOn` another op that is not yet completed, When sync runs, Then it is not sent until the dependency succeeds; if the dependency fails, it stays blocked. [Vitest]
4. Given two tabs are open, When both try to sync, Then only one holds the sync lock (e.g. Web Locks API); the other does nothing; if the holder tab closes, the other can take over. [Vitest where lock is faked; Manual with two tabs]
5. Given an op type with no registered handler, When sync reaches it, Then it is marked failed with a clear reason and does not block other tasks. [Vitest]
6. Given a handler returns a result containing a temp-id mapping, When the engine processes it, Then the remap hook is invoked to rewrite `entityRef`/`dependsOn` of later ops. Slice 1 verifies the hook with a fake handler only (no real op uses temp ids). [Vitest]
7. Given an op is in flight and the tab crashes, When the app restarts, Then the op is re-sent with the SAME idempotency key (safe due to US-5), not duplicated. [Vitest]
8. Given the Background Sync API, When reviewed, Then it is not used (out of scope). [Code review]

### US-8 Server response handling (Must)
As a Technician, I want the app to react sensibly to each server answer, so that transient problems heal themselves and real problems are visible.
1. Given 2xx, When an op is sent, Then the op is removed and the cache row is replaced by the server result (new rowVersion), and pending indicator clears. [Vitest]
2. Given status 0, 5xx, 408 or 429, When sent, Then the op stays queued and is retried with exponential backoff plus jitter (tests inject deterministic jitter/timer). [Vitest]
3. Given a 429 or 503 with `Retry-After` (seconds or HTTP date), When retrying, Then the next attempt is not earlier than that value. [Vitest]
4. Given 401, When sent, Then sync is paused (`paused = true`), the queue is kept, the user is asked to log in again, and the global `authInterceptor` does NOT log out or delete the database for sync traffic. [Vitest]
5. Given the same user logs in again after a 401 pause, When login succeeds, Then sync resumes with the existing queue. [Vitest]
6. Given 400, 403 or 404, When sent, Then the op is marked `failed` with the server's `detail` and correlation id, and the user is shown it. [Vitest]
7. Given 409, When sent, Then the op is marked `conflict` (US-9). [Vitest]
8. Given the failure UI, When an op is failed, Then the user can see the reason; the available actions (retry/discard) follow Open question 4. [Vitest]
9. Given retries keep failing, When the limit is reached, Then behaviour follows Open question 6. [Vitest]

### US-9 Resolve conflicts (Must)
As a Technician, I want to see my change next to the server's version and choose, so that I never lose or overwrite work by accident.
1. Given a 409 on a status change, When the conflict is recorded, Then the app fetches the server's current task and shows "mine vs server" (my status vs current status, plus who/when if available - not currently returned; see Open question 10). [Vitest]
2. Given I choose "keep mine", When confirmed, Then the op is re-queued with the server's new rowVersion and a NEW idempotency key and is sent; on 2xx the conflict clears. [Vitest]
3. Given I choose "discard mine", When confirmed, Then the op (and any later ops for the same task that depended on it) is removed, and the cache shows the server version. [Vitest]
4. Given a conflict is unresolved, When the app restarts, Then the conflict is still shown (persisted in the outbox). [Vitest]
5. Given a "keep mine" resend hits another 409, When it fails, Then the conflict is shown again (no looping auto-retry). [Vitest]
6. Given a conflict exists, When any code path would overwrite, Then there is no path that resends without an explicit user choice (no silent last-write-wins). [Vitest]
7. Given the conflict dialog, When used by keyboard/screen reader, Then actions are reachable and labelled. [Manual]

### US-10 Pending, failed and conflict indicators (Must)
As a Technician, I want to see which tasks have unsynced changes, so that I know what has and has not reached the office.
1. Given a task has queued ops, When I view the list or detail, Then it shows a "pending" indicator. [Vitest]
2. Given any op for a task is failed, Then it shows "failed" (takes precedence over pending); given any is in conflict, Then it shows "conflict" (takes precedence over failed). [Vitest]
3. Given indicators are generic, When a fake second op type is queued, Then the same indicators appear with no component change. [Vitest]
4. Given the last op for a task syncs, When it succeeds, Then the indicator disappears. [Vitest]
5. Given indicators, When rendered, Then state is not conveyed by colour alone (text/icon label). [Manual]

### US-11 Sync state in NgRx (Must)
As a developer, I want a `sync` feature state, so that UI and effects share one source of truth.
1. Given the store, When initialised, Then `sync` has `online`, `pendingCount`, `conflicts`, `paused`. [Vitest]
2. Given browser online/offline events, When they fire, Then `online` updates and the banner reflects it. [Vitest]
3. Given outbox changes, When ops are added/removed, Then `pendingCount` equals the number of not-yet-completed ops. [Vitest]
4. Given conflicts exist, Then `conflicts` lists them (task id + op id); given a 401 pause, Then `paused` is true until resume. [Vitest]
5. Given logout, When it completes, Then `sync` state resets. [Vitest]

### US-12 Extensible op handlers (Must)
As the team, we want slices 2 and 3 to add only a handler, an endpoint and contract tests, so that the engine stays stable.
1. Given a fake second op type with its own handler registered in a test, When ops of both types are queued and synced, Then both run end to end (success, retry, failed, conflict) with NO change to `sync.service.ts`. [Vitest]
2. Given the handler contract, When defined, Then it covers: build request, interpret response, apply result to cache, optional temp-id remap. [Code review]
3. Given the engine file, When slice 2/3 are done, Then `sync.service.ts` has no op-type-specific branches. [Code review]
4. Given the status handler, When it is registered, Then it uses the same registry as the fake handler (no special case). [Vitest]

### US-13 AI suggest remains online-only (Must)
As a Manager or Technician, I want AI suggestions unchanged, so that the human-confirm gate and guards still apply.
1. Given I am offline, When I open Suggest, Then the action is disabled with an explanation; nothing is queued. [Vitest]
2. Given the service worker and cache, When `/tasks/suggest` is called, Then it is never cached or replayed and `[Idempotent]` is not applied to it. [Manual + xUnit (attribute absent)]
3. Given online use, When a draft is returned, Then a human still confirms before anything is written; rate limit and `TaskDraftValidator` behave as before (existing tests stay green). [xUnit]

### US-14 Service worker and offline UI banner behaviour (Should)
As a Technician, I want clear connectivity feedback, so that I know whether I am seeing live or cached data.
1. Given I go offline, When the status changes, Then the banner appears within the same session without reload. [Vitest]
2. Given the banner, When shown, Then it uses an ARIA live region (`role="status"`). [Vitest]
3. Given a new app version is deployed, When the service worker finds an update, Then behaviour follows Open question 11. [Manual]

## Non-functional requirements
- Authorization: status endpoint is `[Authorize]`; further restrictions per Open question 2. Idempotency keys and stored responses are scoped by `UserId`; one user can never replay another's response. Role/ownership checks apply at sync time too (a 403 becomes a `failed` op).
- Security of cached data: IndexedDB is not encrypted (out of scope); therefore store only data the API already returns to that user, never the password or the JWT in IndexedDB (JWT stays in `localStorage` as today). Database deleted on logout. Per-user database name prevents cross-user reads. Treat cached text as untrusted when rendering (Angular escaping; no `innerHTML`).
- Idempotency table: stored responses must not contain secrets; keys expire (retention: Open question 7); table cleanup mechanism is a design item.
- Storage limits: cache only the user's assigned tasks plus opened details; handle `QuotaExceededError` without crashing (show a message, keep the outbox ahead of read cache when evicting). Request persistent storage is optional. [Vitest with a faked quota error]
- Performance: opening the cached list renders from IndexedDB without waiting for a network timeout. Assumption: target under 1 s for up to a few hundred cached tasks (confirm).
- Reliability: outbox writes are durable before the UI reports "saved offline". Sync is safe to interrupt at any point (idempotency).
- Observability: every sync request goes through the existing correlation-id interceptor; failed ops display the server correlation id; backend logs idempotent replays and conflicts (no PII, no stack traces to clients).
- Backend conventions: Problem(...) bodies for all errors, time via `IClock`, outcome enum not exceptions, new EF migration with the model change, CORS exposes `Idempotency-Key`-related headers if any are returned (design item).
- Rate limiting: sync retries must respect 429 + `Retry-After`; the engine must not burst when many ops are queued (assumption: sequential per task; confirm concurrency across tasks in Design).
- Accessibility: banner and indicators have text alternatives; conflict dialog keyboard accessible.
- AI gate: unchanged (see US-13).
- Testing: no real Gemini calls; API tests use the existing SQL Server per-test database; frontend tests use `fake-indexeddb`. Test results must be reported only after running them.

## Open questions (with recommended defaults)
1. How is "my assigned tasks" determined? There is no User->Technician link, no user id in the JWT or login response, and no technician filter on `GET /tasks`. Recommended: add `User.TechnicianId` (nullable FK, seeded for bruno/chidi), put a `sub` (user id) and `technicianId` claim in the JWT, return `userId` in `LoginResultDto`, and add a `technicianId` filter to `GET /tasks` (server-side, so the offline cache can fetch exactly "mine"). The `fieldtask-<userId>` name needs the user id. This is a backend model change (migration) not named in the fixed decisions; confirm it belongs in slice 1.
2. Who may change status? Today any authenticated user could (no rules exist). Recommended: a Technician only on tasks assigned to them; a Manager on any task; otherwise 403.
3. Allowed transitions? Recommended: Assigned -> Done and Done -> Assigned (reopen) by Technician/Manager; Open -> Assigned stays with the assign endpoint only (needs a technician); technician may not set Open; Manager may set any status. Needs a business decision (e.g. may Done go back to Open?).
4. What can the user do with a failed op? Recommended: show reason with "Retry" (re-queue) and "Discard" (remove op, restore server value in cache).
5. Logout with unsynced ops? Recommended: warn and require confirmation, then delete the database (decision 2 says deleted on logout); if offline, still allow logout after confirmation.
6. Maximum retries / time before an op becomes failed for transient errors? Recommended: keep retrying with backoff capped at 5 minutes between attempts, never mark failed for transient errors alone; after 10 consecutive attempts surface a "still trying" warning, no auto-discard.
7. Idempotency key retention? Recommended: 24 hours, cleaned by a periodic job or lazily on access. Longer retention is needed if a device stays offline for days: the client generates the key at queue time, so a key older than retention is treated as new and a replay after expiry could double-apply; the rowVersion check then prevents silent duplication for status changes.
8. Which endpoints get `[Idempotent]` in this slice? Recommended: only `PUT /tasks/{id}/status`. Assign, create and delete are not touched until slices 2-3. Is the header mandatory (400 if missing) or optional on `[Idempotent]` endpoints? Recommended: mandatory on the status endpoint.
9. Should failed (5xx) first attempts be stored for replay? Recommended: no, only completed 2xx/4xx business responses are stored; 5xx is not stored.
10. What does "server version" show in the conflict view? The API returns no "changed by / changed at". Recommended: show server status, technician and the task's current detail only; no who/when in slice 1.
11. Service-worker update behaviour? Recommended: detect update, show a "New version available - reload" prompt (never auto-reload while there are queued ops or an open form).
12. A DIFFERENT user logs in on a device with a queued outbox of the previous user? Recommended: since logout deletes the database, the next user starts clean; if the previous token expired offline (no logout), the previous user's database stays untouched and unsynced until that user logs in again; the new user cannot see or send it. Confirm that the stale database may linger (and when to purge, e.g. after N days).
13. JWT expires while offline (8 h lifetime, no refresh)? Recommended: keep the user in the app in read/queue mode offline (token expiry is only checked by the server); on reconnect the first sync gets 401, so sync pauses and the user logs in again as the SAME user; if a different user logs in, see question 12. Is allowing offline use past token expiry acceptable?
14. Is the offline cache limited to tasks of the logged-in technician for Managers too? Recommended: offline mode targets Technicians (per feature name); for Managers cache only opened details and offer no offline writes. Confirm.
15. Whether the 401 interceptor behaviour change (do not log out on sync-originated 401) is acceptable for ordinary online requests, which keep the current logout-on-401. Recommended: yes; only requests marked as sync traffic are exempt.

## Decisions (human, 2026-12-20)
- All recommended defaults for open questions 1-15 are **accepted**.
  - Q3: Technician may move Assigned <-> Done on tasks assigned to them; Manager may set any status (so a Manager can reopen Done -> Open).
  - Q12: the stale database of a user whose token expired offline may linger and stays invisible to other users. The purge period (N days) is still open: the architect proposes options at Gate 1.
- Slice 1 is delivered in two parts:
  - **1a (backend):** User<->Technician link plus JWT claims, `technicianId` filter, status endpoint, `[Idempotent]` filter plus migration, shared 409 helper.
  - **1b (frontend):** PWA, Dexie, outbox, sync engine, conflict UI, indicators, NgRx sync state.
  - 1a is implemented, tested and reviewed before 1b starts.

## Decision (human, 2026-12-25): who may assign tasks (security review B1)
Option B: a **Technician** may assign a task **only to themselves** and **only if the task has no technician yet**.
Anything else from a Technician (assigning another technician, or reassigning/taking an already-assigned task) -> 403.
A Technician whose user has no linked technician -> 403. A **Manager** may assign any task to any technician (unchanged).

## Decisions (human, 2026-12-26): sync engine edge cases (B7 todos)
1. `enqueue` with an op type that has no handler: reject immediately; nothing is stored.
2. Status 0 (network failure) during a drain pass: stop the pass (the device is offline).
3. A conflicted op keeps the user's optimistic view (with the conflict indicator) until the user resolves it.
4. A 409 whose body has no `current`: the op becomes `failed` with `lastError` (no conflict dialog possible).
5. `retryFailed` / `discardFailed` on an unknown op id or an op that is not failed: no-op.
6. `snapshot$` replays the latest value to late subscribers and may emit an empty snapshot before `start()`.

## Decisions (human, 2026-12-26): resolveConflict edge cases (B8 todos)
1. `resolveConflict` with an unknown op id: no-op.
2. `resolveConflict` on an op that is not in conflict (pending or failed): no-op.
3. `resolveConflict` called twice on the same op (e.g. double-click): the second call is a no-op.
