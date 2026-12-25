# Design: Offline mode for technicians (IndexedDB) - slice 1 of 3

Status: Draft for Gate 1. Requirements: `docs/requirements/offline-indexeddb.md` (14 stories, 84 ACs, decisions of 2026-12-20).
ADR: `docs/adr/0001-offline-sync.md`. Skill draft for later slices: `.claude/skills/offline-sync/SKILL.md`.
Branch: `feature/offline-indexeddb`. Slice 1 ships as **1a (backend)**, then **1b (frontend)**; 1a does not depend on 1b.

---

## 0. Guiding principle: cost of the next op

After slice 1, adding an offline op (slice 2 create with temp ids, slice 3 assign / add note) must cost only:

| Layer | What a new op adds | What it must NOT touch |
|---|---|---|
| Backend | one endpoint returning `TaskDetailDto`, `[Idempotent]` on it, `this.ConcurrencyConflict(current)` for 409 | `IdempotencyFilter`, `IdempotencyStore`, the 409 helper |
| Frontend | one `ops/<name>.handler.ts`, one `provideOfflineOpHandler(XxxHandler)` line, one `runOfflineHandlerContract(...)` spec | `sync.service.ts`, `conflict-resolution.ts`, sync NgRx feature, indicators, conflict dialog, Dexie schema |

Everything below is generalised **only** as far as those three planned ops need (all are task ops whose server result is a
`TaskDetailDto`). No generic entity framework, no plugin system for stores, no generic merge engine (YAGNI).

---

## 1. Overview

### 1.1 Approach
The SPA becomes a PWA whose shell is cached by the Angular service worker. Task data never goes through the SW: it is
cached in a per-user Dexie database `fieldtask-<userId>` (read cache + outbox + meta). Every status change, online or
offline, is written to the outbox first and applied optimistically; a single-tab sync engine drains the outbox in creation
order through a registry of op handlers, one per op type. Each write carries an `Idempotency-Key`; the API's `[Idempotent]`
filter stores the first completed response per `(UserId, Key)` so a resend is replayed, not re-applied. Lost updates are
prevented by `RowVersion` (409 with the server's current task in the body); a conflict is never resolved silently - the user
picks "keep mine" or "discard mine".

### 1.2 Components - 1a (backend)

```mermaid
flowchart LR
  subgraph Browser
    SPA[Angular SPA]
  end
  subgraph API[FieldTask.Api - pipeline order unchanged]
    C1[CorrelationId] --> C2[Serilog request log] --> C3[ExceptionHandling] --> C4[HTTPS] --> C5[CORS] --> C6[AuthN] --> C7[AuthZ] --> C8[RateLimiter] --> EP
    subgraph EP[MVC endpoint]
      F1[Authorization filters] --> F2["IdempotencyFilter (resource filter, [Idempotent])"] --> F3[Model binding + ApiController 400] --> A1[TasksController.ChangeStatus]
    end
    A1 --> S1[ITaskService.ChangeStatusAsync]
    F2 --> S2[IIdempotencyStore]
    BG[IdempotencyCleanupService] --> S2
  end
  S1 --> DB[(SQL Server: ServiceTasks, Users.TechnicianId)]
  S2 --> DB2[(SQL Server: IdempotencyRecords)]
  SPA -- "PUT /api/v1/tasks/{id}/status + Idempotency-Key" --> C1
  SPA -- "POST /auth/login -> userId, technicianId" --> C1
  SPA -- "GET /tasks?technicianId=&pageSize=100" --> C1
```

### 1.3 Components - 1b (frontend)

```mermaid
flowchart TB
  subgraph UI[features/]
    LP[TaskListPage] & DP[TaskDetailPage] & SP[SuggestTaskPage]
    SUI[features/sync/ui: OfflineBanner, SyncIndicator, ConflictDialog, FailedOpsPanel]
  end
  subgraph NGRX[NgRx]
    TE[tasks / taskDetail effects] --> TS[tasks / taskDetail state]
    SE[sync effects] --> SS[sync state: online, pendingCount, conflicts, paused, ...]
  end
  subgraph CORE[core/offline - no NgRx, no UI]
    CONN[ConnectivityService]
    SYNC["SyncService (HUMAN)"]
    CR["conflict-resolution (HUMAN)"]
    REG[OFFLINE_OP_HANDLERS multi-provider]
    H1[StatusChangeHandler]
    CACHE[OfflineCache] & OUT[Outbox]
    DBM[OfflineDbManager: fieldtask-userId]
    LOCK[SyncLock: Web Locks]
    COORD[OfflineSessionCoordinator]
  end
  API[(TaskApiService -> HttpClient -> correlationId + auth interceptors)]
  SW[Angular service worker: app shell only]
  LP & DP --> TE
  TE --> CACHE
  TE --> API
  TE -- enqueue --> SYNC
  SUI --> SS
  SE <--> SYNC
  SE <--> CONN
  SYNC --> REG --> H1 --> API
  SYNC --> OUT & CACHE & LOCK
  SYNC --> CR
  CACHE & OUT --> DBM
  COORD --> DBM & SYNC
```

---

## 2. Backend (slice 1a)

### 2.1 User <-> Technician link (accepted Q1)

**Entity** (`Domain/Entities/User.cs`): add `int? TechnicianId` and `Technician? Technician`. Nullable: managers have none.
No back-navigation on `Technician` (not needed; YAGNI).

**DbContext** (`OnModelCreating`, `User` block):
- `HasOne(u => u.Technician).WithMany().HasForeignKey(u => u.TechnicianId).OnDelete(DeleteBehavior.SetNull)`
- `HasIndex(u => u.TechnicianId).IsUnique().HasFilter("[TechnicianId] IS NOT NULL")` - one login per technician
  (consistency in the DB, not only in C#).

**Migration**: `AddUserTechnicianLink` (nullable column + FK + filtered unique index; no data loss, no default needed).

**Seeding / backfill** (`DbSeeder.Seed`): today users are only seeded when the table is empty and are seeded *before*
technicians, so existing databases would never get the link. Add one idempotent step **after** technicians are ensured:

```
LinkSeededUsers: { "bruno" -> "Bruno Silva", "chidi" -> "Chidi Okafor" }
for each pair: if user exists && user.TechnicianId is null && technician with that Name exists -> set link
SaveChanges once
```
`alice` (Manager) is deliberately **not** linked to "Alice Chen" (accepted Q14: offline targets technicians). Flag: the
"Alice Chen" technician then has no login; harmless for the demo.

### 2.2 JWT claims and login response

`IJwtTokenService.CreateToken(User user)` (was `(string username, string role)`):
- claims: `sub` = `user.Id` (`JwtRegisteredClaimNames.Sub`), `ClaimTypes.Name`, `ClaimTypes.Role` (unchanged), and
  `technicianId` (custom, only when not null).
- inject `IClock`; `expires: clock.UtcNow.AddHours(8)`. This fixes an existing convention breach
  (`JwtTokenService.cs:28` uses `DateTime.UtcNow`). Test note: JwtBearer validates lifetime against real time, so endpoint
  tests that inject a `FakeClock` must start it at `DateTime.UtcNow`.

Inbound mapping stays on (default), so `sub` arrives as `ClaimTypes.NameIdentifier`. One small helper is the only place
that knows this - `Auth/UserClaims.cs` (new):

```csharp
public static class UserClaims
{
    public const string TechnicianId = "technicianId";
    public static int? GetUserId(this ClaimsPrincipal user);        // NameIdentifier, falling back to "sub"
    public static int? GetTechnicianId(this ClaimsPrincipal user);
    public static TaskActor ToTaskActor(this ClaimsPrincipal user); // throws if no user id (cannot happen behind [Authorize] with new tokens)
}
```

`LoginResultDto(string Token, string Username, string Role, int UserId, int? TechnicianId)` - fields appended, existing
clients unaffected. `AuthController` passes the `User` entity to the token service.

Transition risk: tokens issued before deploy have no `sub`/`technicianId` (valid up to 8 h). They get 401 from
`[Idempotent]` endpoints ("log in again") and 403 on status changes as a technician. Acceptable; local-only today.

### 2.3 `GET /api/v1/tasks` technician filter

- New query parameter `int? technicianId` -> `query.Where(t => t.TechnicianId == technicianId)` (index on
  `ServiceTasks.TechnicianId` already exists). No new authorization: every authenticated user can already list all tasks.
- Ordering becomes `OrderByDescending(CreatedAt).ThenByDescending(Id)`: the client now walks every page (US-2.7) and a
  non-unique sort key can skip or repeat rows across pages.
- `TaskListItemDto` gains `byte[] RowVersion` (appended). **Requirement/code conflict:** US-3.1 queues a status change with
  "the cached rowVersion", but tasks cached from the list (US-2.1) have none today; without this the client would need one
  `GET /tasks/{id}` per assigned task (N+1). Gate 1 item.
- `pageSize > 100` still silently becomes 10 (existing behaviour). The client always sends exactly `pageSize=100`.
  Complexity: `ceil(n/100)` round trips, each an indexed, paged SQL query.

### 2.4 `PUT /api/v1/tasks/{id}/status`

**Request** (`Dtos/TaskDtos.cs`):
```csharp
public record ChangeTaskStatusDto(
    [Required, EnumDataType(typeof(TaskStatusEnum))] TaskStatusEnum? Status,  // nullable so "missing" is a 400, not 0
    [Required, Length(8, 8)] byte[] RowVersion);                             // SQL rowversion is 8 bytes
```
`JsonStringEnumConverter` accepts integers, so `99` would bind; `[EnumDataType]` turns it into a 400. Bad base64 in
`rowVersion` already fails binding -> 400 via `[ApiController]`.

**Response**: `200 TaskDetailDto` (new `RowVersion`).

**Service** (`ITaskService`):
```csharp
Task<ChangeStatusResult> ChangeStatusAsync(int id, TaskStatusEnum status, byte[] rowVersion, TaskActor actor, CancellationToken ct = default);

public record TaskActor(int UserId, bool IsManager, int? TechnicianId);
public enum ChangeStatusOutcome { Success, TaskNotFound, Forbidden, ConcurrencyConflict, TransitionNotAllowed }
public record ChangeStatusResult(ChangeStatusOutcome Outcome, TaskDetailDto? Task); // Success: updated; Conflict/TransitionNotAllowed: current
```

**Transition rules** (accepted Q2/Q3) as a pure, static policy in `Domain/TaskStatusTransitions.cs` (mirrored in the SPA for
US-3.4; the server is the authority):

| Actor | Allowed | Notes |
|---|---|---|
| Technician | current in {Assigned, Done} and target in {Assigned, Done}, **only** if `task.TechnicianId == actor.TechnicianId` | same-status is a no-op write (still concurrency-checked) |
| Manager | any -> any | see Gate 1 item: Manager setting `Assigned` on a task with no technician |

`TechnicianId` is not changed by this endpoint (setting `Open` does not unassign; assignment stays with `/assign`).

**Check order** (each step returns an outcome, no exceptions for control flow):
1. Load task tracked with `Notes` + `Technician`. Missing -> `TaskNotFound` (404 via existing `TaskNotFound(id)`).
2. Ownership: not manager and (`actor.TechnicianId` null or task not assigned to it) -> `Forbidden` (403). Authorization on
   the *resource*, evaluated on the server's current state, so a task reassigned while the device was offline yields a
   `failed` op, not a "keep mine" choice the user can never win.
3. Stale `rowVersion` (pre-check `!task.RowVersion.SequenceEqual(dto.RowVersion)`) -> `ConcurrencyConflict` with the current
   task (409). Before the transition check so the user sees the server version rather than a rule error about a state they
   never saw.
4. Transition not allowed -> `TransitionNotAllowed` (422). Only reachable by a client that skipped US-3.4.
5. Write: set `Status`, force `IsModified = true` on `Status`, set `RowVersion` original value (mirrors
   `TaskService.cs:104-116`, US-4.7). `DbUpdateConcurrencyException` (race after the pre-check) -> reload with
   `GetTaskByIdAsync` -> `ConcurrencyConflict` with that current task (or `TaskNotFound` if deleted meanwhile).
6. Log `"Task {TaskId} status {From} -> {To} by user {UserId}"` (repudiation; no PII beyond an id).

**Controller** (thin, `switch` like `AssignTask`):

| Status | When | Body |
|---|---|---|
| 200 | Success | `TaskDetailDto` |
| 400 | binding/validation, missing/invalid `Idempotency-Key` | ProblemDetails |
| 401 | no/invalid JWT (middleware), or token without `sub` on an `[Idempotent]` endpoint | - / ProblemDetails |
| 403 | `Forbidden` | ProblemDetails "You can only change the status of tasks assigned to you." |
| 404 | `TaskNotFound` | existing "Task not found" shape |
| 409 | `ConcurrencyConflict` | shared helper, `current` = server task |
| 422 | `TransitionNotAllowed`, or key reused with a different body | ProblemDetails |
| 429 | same key still in progress (see 2.5) | ProblemDetails + `Retry-After: 1` |

Attributes: `[HttpPut("{id:int}/status")]`, `[Idempotent]`, `[ProducesResponseType]` for each status. Class-level
`[Authorize]` applies; no role policy (ownership is resource-level, inside the service).

### 2.5 `[Idempotent]` filter

**Where it sits.** It is an MVC **resource filter** (`IAsyncResourceFilter`), created through `IdempotentAttribute :
Attribute, IFilterFactory` that resolves a scoped `IdempotencyFilter` from DI. The README middleware order is therefore
**unchanged**: Correlation -> Serilog -> ExceptionHandling -> HTTPS -> CORS -> AuthN -> AuthZ -> RateLimiter -> endpoint.
Inside the endpoint: authorization filters -> **IdempotencyFilter** -> model binding -> `[ApiController]` 400 -> action ->
result. Consequences:
- 401, policy 403 and rate-limit 429 never reach it, so they are never stored and never "use up" a key.
- It runs before model binding, so a replay short-circuits without binding or touching the service.
- Exceptions thrown inside still reach `ExceptionHandlingMiddleware` (generic 500, correlation id).
- Why not middleware: it would need endpoint-metadata lookups and a new pipeline step to document; a filter is opt-in per
  action, which is exactly US-5.8. README gets a short note under step 7 "Endpoints". (README is already out of date: it
  lists 7 steps and omits `UseRateLimiter`, `Program.cs:100`; fix in the same doc task.)

**Table** `IdempotencyRecords` (entity `Domain/Entities/IdempotencyRecord.cs`, migration `AddIdempotencyRecords`):

| Column | Type | Notes |
|---|---|---|
| Id | bigint identity PK | |
| UserId | int, FK -> Users (cascade) | from the validated token, never from the request |
| Key | varchar(64) | `Idempotency-Key` header; same charset rule as correlation id (`[A-Za-z0-9-_.:]`, 1..64) |
| RequestHash | char(64) | SHA-256 hex of `METHOD \n path+query \n raw body` - same key on another task id = mismatch |
| StatusCode | int NULL | NULL = in progress |
| ResponseBody | nvarchar(max) NULL | exact bytes written (UTF-8 JSON), capped at `MaxStoredResponseBytes` |
| ResponseContentType | nvarchar(100) NULL | |
| ResponseLocation | nvarchar(2048) NULL | for slice 2 `201 Created` replays |
| CreatedAt / ExpiresAt / LockedUntil | datetime2 | from `IClock` |

Indexes: **unique `(UserId, Key)`**; non-unique `ExpiresAt` (cleanup). Options (`appsettings.json`, section
`Idempotency`, non-secret): `RetentionHours = 24` (Q7), `LeaseSeconds = 30`, `MaxStoredResponseBytes = 65536`,
`CleanupIntervalMinutes = 60`.

**Store** (`Idempotency/IIdempotencyStore.cs`, `IdempotencyStore.cs`; SRP: filter = HTTP, store = persistence):
```csharp
Task<IdempotencyBegin> TryBeginAsync(int userId, string key, string requestHash, CancellationToken ct);
    // -> Started(recordId) | Replay(StoredResponse) | HashMismatch | InProgress
Task CompleteAsync(long recordId, StoredResponse response, CancellationToken ct);
Task AbandonAsync(long recordId, CancellationToken ct);      // delete: the retry executes again (Q9, US-5.10)
Task<int> PurgeExpiredAsync(DateTime now, CancellationToken ct);
```
It uses the scoped `FieldTaskDbContext` but never leaves tracked entities behind (`AsNoTracking` reads, detach after insert,
`ExecuteUpdateAsync`/`ExecuteDeleteAsync` for updates), so it cannot leak into the action's unit of work.

**`TryBeginAsync` algorithm** ("claim first, then execute"):
1. Read `(UserId, Key)`. If found and `ExpiresAt <= now`: delete it (conditional on `ExpiresAt <= now`) and treat as absent
   (lazy expiry, US-5.6).
2. Absent: INSERT `{StatusCode = NULL, LockedUntil = now + lease, ExpiresAt = now + retention}`. On unique violation
   (`SqlException` 2601/2627) another request won the race: re-read and continue at 3. **This index is what guarantees
   "exactly one executes" (US-5.7).**
3. Found: `RequestHash` differs -> `HashMismatch` (422). `StatusCode` set -> `Replay`. In progress and `LockedUntil > now`
   -> `InProgress`. In progress but lease expired (server crashed mid-request) -> take over with a conditional
   `UPDATE ... SET LockedUntil = now + lease WHERE Id = @id AND StatusCode IS NULL AND LockedUntil <= now`; 1 row ->
   `Started`, 0 rows -> re-read once.

**Filter flow**:
1. `userId = User.GetUserId()`; none -> 401 ProblemDetails "Please log in again".
2. Header `Idempotency-Key` missing/blank/invalid -> 400 (accepted Q8: mandatory).
3. `Request.EnableBuffering()`, hash, rewind.
4. `TryBeginAsync`: `Replay` -> write stored status/content-type/location/body + `Idempotency-Replayed: true`, log
   `"Idempotent replay of key {IdempotencyKey} for user {UserId} on {Path}"`. `HashMismatch` -> 422. `InProgress` -> 429 +
   `Retry-After: 1`.
5. `Started`: wrap `Response.Body` in a tee stream (writes through, copies up to the cap), `await next()`.
6. After: exception, cancellation, status >= 500, or body over the cap -> `AbandonAsync`; otherwise (2xx/4xx) ->
   `CompleteAsync`. Both with `CancellationToken.None` (the request token may already be cancelled). Restore the body stream.

Design notes:
- **Why 429 and not 409 for "in progress"** (the IETF idempotency-key draft suggests 409): our client maps 409 to the
  conflict dialog. 429 + `Retry-After` makes the client do the right thing (wait, resend, get the replay) with no
  special case. Gate 1 item.
- **Stored 4xx bodies** keep the original `correlationId` inside the body; the replay's response header carries the new
  one. Both are searchable; the body points at the request that actually executed.
- **Atomicity window**: the business write and `CompleteAsync` are two transactions. If the process dies between them, the
  lease expires and a retry re-executes. For the status endpoint the `rowVersion` is now stale, so it returns 409 (shown as a
  conflict where "server" equals "mine") - never a double apply. Rejected alternative: one transaction around claim +
  action, because slice 2's create calls Gemini (embedding) inside the action and we never hold a transaction across an
  external call.
- CORS: add `Idempotency-Replayed` to `WithExposedHeaders` (`Program.cs:39`). The request header is already allowed
  (`AllowAnyHeader`).
- Not applied to `/tasks/suggest` (US-13.2; a test asserts the attribute is absent).

**Cleanup**: `Idempotency/IdempotencyCleanupService : BackgroundService` with a `PeriodicTimer`
(`CleanupIntervalMinutes`), a new DI scope per tick, `PurgeExpiredAsync(clock.UtcNow)` deleting in batches of 1000 with
`ExecuteDeleteAsync`. Safe with several replicas (idempotent deletes). Lazy expiry in `TryBeginAsync` keeps correctness even
if the job is late; the job only bounds table size.

### 2.6 Shared 409 helper

`Controllers/ConflictResults.cs`:
```csharp
public static class ConflictResults
{
    public const string CurrentExtension = "current";
    public static ObjectResult ConcurrencyConflict(this ControllerBase controller, object? current,
        string detail = "The task was changed by someone else since you loaded it.");
}
```
It builds the body through `controller.ProblemDetailsFactory` (so `CustomizeProblemDetails` adds `correlationId`, like every
other error) and puts the server's current `TaskDetailDto` in `extensions.current`. `AssignTask` is refactored to use it
(its result carries the current task on conflict), so there is one 409 shape.

**Recommendation: include `current`.** It saves a GET, removes the race between "409" and "GET" (the GET might already see a
newer version), and works the same when the 409 is replayed. No new disclosure: any authenticated user can already
`GET /tasks/{id}`. The name `current` is entity-neutral so the client engine never needs op-specific parsing.

### 2.7 Time
`IClock` in `ChangeStatusAsync` logging context, `IdempotencyStore` (`CreatedAt`, `ExpiresAt`, `LockedUntil`), cleanup job,
and `JwtTokenService`. No `DateTime.UtcNow` in new code. `FakeClock` becomes mutable (`UtcNow { get; set; }`,
`Advance(TimeSpan)`); existing `new FakeClock(dt)` call sites keep compiling.

### 2.8 Backend test plan (xUnit, real SQL Server, no Gemini)

| Test class | Kind | Covers |
|---|---|---|
| `UserTechnicianLinkTests` | `SqlServerTestDatabase` + `DbSeeder` | link backfill is idempotent; alice unlinked; unique filtered index rejects two users per technician |
| `AuthEndpointTests` (extend) | `AuthApiFactory` | login returns `userId` and `technicianId` (bruno) / null (alice); token has `sub`, `technicianId` (US-6.6) |
| `TaskServiceTests` (extend) | service | `technicianId` filter; stable order across pages; list items carry `RowVersion` |
| `ChangeStatusServiceTests` | service, `FakeClock` | each transition row of the table; 404; 403 not-own and no-technician; 409 stale with `current`; 422; no-op same status with stale rowVersion -> 409 (US-4.7); race via two contexts -> 409 |
| `ChangeStatusEndpointTests` | `AuthApiFactory` | 200 + new rowVersion (US-4.1); 409 body has `correlationId` and `current` (US-4.2); 404 shape (US-4.3); 400 missing/short rowVersion, `"Foo"`, `99` (US-4.4); 401 no token, 403 chidi on bruno's task (US-4.5) |
| `IdempotencyStoreTests` | `SqlServerTestDatabase`, `FakeClock` | begin/complete/replay; hash mismatch; per-user isolation (US-5.5); expiry treated as new (US-5.6); second begin on a second context -> `InProgress` (US-5.7); stale lease takeover; `PurgeExpiredAsync` deletes only expired |
| `IdempotencyEndpointTests` | `AuthApiFactory` + `FakeClock` in DI | missing key 400 (US-5.1); first call stored (US-5.2); replay same status/body + `Idempotency-Replayed`, rowVersion unchanged (US-5.3); different body 422 (US-5.4); other user same key executes (US-5.5); after `Advance(24h+1s)` executes again (US-5.6); two concurrent identical requests -> task modified once (US-5.7); test-only `[Idempotent]` action throwing -> 500 then retry executes (US-5.10, via a test controller in the test assembly); `/suggest` has no `IdempotentAttribute` (US-13.2) |
| `ConflictResultsTests` | `AuthApiFactory` | assign 409 now has `current` and `correlationId` |

The existing suites (AI validator, rate limit, middleware) must stay green (US-13.3).

---

## 3. Frontend (slice 1b)

### 3.1 Folder layout

```
src/app/core/
  clock.ts                         CLOCK (now(): number), ID_GENERATOR (() => string), RANDOM (() => number) tokens
  models/status-transitions.ts     allowedTargets(current, role, isMine) - mirror of server table (US-3.4)
  offline/
    offline.config.ts              OFFLINE_ENABLED token (from environment.offline.enabled), purge days
    provide-offline.ts             provideOffline(): repositories (Dexie or in-memory), handlers, SW, initializer
    sync-http-context.ts           SYNC_REQUEST HttpContextToken + syncRequestContext()
    connectivity.service.ts
    offline-session.coordinator.ts opens per-user DB, starts/stops/resumes sync on session changes, logout, Q12 purge
    db/
      offline-db.models.ts         EntityRef, CachedTask, TaskSnapshot, OutboxOp, MetaEntry
      offline-db.ts                FieldTaskOfflineDb (Dexie) + OFFLINE_DB_VERSIONS
      offline-db-manager.ts        open(userId) / close() / deleteFor(userId) / purgeStale(); localStorage registry
    offline-cache.ts               OfflineCache interface + DexieOfflineCache
    outbox.ts                      Outbox interface + DexieOutbox
    in-memory-offline-store.ts     both interfaces in memory (flag off: no IndexedDB, US-1.2)
    ops/
      offline-op-handler.ts        OfflineOpHandler<P,R>, OFFLINE_OP_HANDLERS, provideOfflineOpHandler, IdMapping, ConflictField
      status-change.handler.ts (+ .spec.ts using the contract suite)
    sync.service.ts                HUMAN - engine
    sync-lock.ts                   SyncLock interface (agent) + WebLocksSyncLock (HUMAN)
    conflict-resolution.ts         HUMAN - keep mine / discard mine
    entity-indicator.ts            pure precedence conflict > failed > pending (US-10.2)
    testing/
      offline-test-bed.ts          createOfflineTestBed()
      offline-handler-contract.ts  runOfflineHandlerContract()
      fake-note.handler.ts         second op type for the extensibility test
      fake-sync-lock.ts, fake-connectivity.ts
src/app/features/sync/
  state/ sync.actions.ts, sync.reducer.ts (createFeature), sync.effects.ts
  ui/    offline-banner/, sync-indicator/, conflict-dialog/, failed-ops-panel/, confirm-dialog/
```
`core/offline` has no NgRx and no UI (testable in isolation); `features/sync` binds it to the store and the shell. The sync
state is registered at root (`app.config.ts`) because the banner lives in the shell, unlike the lazy task features.

### 3.2 Dexie schema v1 and upgrades

Database name `fieldtask-<userId>` (US-6.1). Never stores the JWT or password (NFR).

```ts
// OFFLINE_DB_VERSIONS[0]
{ version: 1, stores: {
    tasks:  'key, assignedToMe',                    // key = entityKey 'server:12' (slice 2 adds 'temp:<uuid>' with no schema change)
    outbox: '++seq, &opId, entityKey, dependsOn',   // seq = creation order
    meta:   'key',                                  // { key: 'owner', value: userId }, { key: 'assignedRefreshedAt', ... }
} }

interface EntityRef { kind: 'server' | 'temp'; id: number | string }
type TaskSnapshot = TaskListItemDto & { notes?: TaskNoteDto[] };      // rowVersion now on the list DTO
interface CachedTask {
  key: string; server: TaskSnapshot; view: TaskSnapshot;              // view = server + optimistic ops replayed
  assignedToMe: 0 | 1; detailCached: 0 | 1; cachedAt: number;         // 0/1 because booleans are not indexable
}
interface OutboxOp<P = unknown> {
  seq?: number; opId: string; type: string;
  entityRef: EntityRef; entityKey: string; dependsOn: string | null;  // dependsOn = opId
  payload: P; idempotencyKey: string;                                 // = opId at enqueue; rotated on "keep mine"
  status: 'pending' | 'failed' | 'conflict';                          // in-flight is memory-only, so a crash resends (US-7.7)
  attempts: number; nextAttemptAt: number; createdAt: number;
  lastError?: { status: number; title?: string; detail?: string; correlationId?: string };
  conflict?: { current: TaskDetailDto; fields: ConflictField[] };
}
```
Upgrade strategy: versions are an append-only array applied in a loop (`db.version(v).stores(s).upgrade(fn)`); never edit a
shipped version. The US-6.4 test opens a v1 DB, writes tasks + ops, closes, reopens with v1 plus a test-only v2 (new store +
index), and asserts data survived and the new store exists. `db.on('versionchange')` closes the connection so another tab's
upgrade or a logout deletion is never blocked. On open, `meta.owner` must equal the session user id, else close and refuse
(defence in depth for US-6.3).

**Quota (NFR)**: cache writes catch `QuotaExceededError` -> notification "Offline storage is full; some tasks may not be
available offline", app keeps running. Outbox writes on quota: evict cache rows with `assignedToMe = 0` and no ops, retry
once; if still failing throw `StorageFullError` and the UI says the change was **not** saved (the outbox outranks the read
cache; "saved offline" only after the write commits).

### 3.3 Repositories

```ts
export interface OfflineCache {
  getTask(key: string): Promise<CachedTask | undefined>;
  listAssigned(): Promise<TaskSnapshot[]>;                              // views, for the offline list
  putServerTask(dto: TaskListItemDto | TaskDetailDto, flags: { assigned?: boolean; detail?: boolean }): Promise<void>;
  replaceAssigned(items: TaskListItemDto[], keepKeys: ReadonlySet<string>): Promise<void>; // US-2.6
  setView(key: string, view: TaskSnapshot): Promise<void>;
  remapKey(from: string, to: string): Promise<void>;                    // temp-id hook (slice 2)
  getMeta<T>(key: string): Promise<T | undefined>; setMeta<T>(key: string, value: T): Promise<void>;
}
export interface Outbox {
  add(op: OutboxOp): Promise<OutboxOp>;          // durable before resolve
  all(): Promise<OutboxOp[]>;                     // ordered by seq
  update(op: OutboxOp): Promise<void>; remove(opIds: string[]): Promise<void>;
  forEntity(entityKey: string): Promise<OutboxOp[]>;
  remapEntity(mapping: IdMapping): Promise<void>; // rewrites entityRef/entityKey of later ops
  changes$: Observable<void>;                     // Dexie liveQuery: also fires for writes from other tabs
}
```
`replaceAssigned` in one transaction: set `assignedToMe = 0` on all, upsert the new items with `assignedToMe = 1` (keeping
`view` for keys with ops), then delete rows with `assignedToMe = 0 && detailCached = 0` that have no ops. O(n) for n cached
tasks.

### 3.4 Op handler contract and registry

```ts
export interface IdMapping { from: EntityRef; to: EntityRef }            // temp -> server (slice 2)
export interface ConflictField { label: string; mine: string; server: string } // plain text, rendered escaped
export interface SuccessOutcome { server: TaskDetailDto; idMapping?: IdMapping }

export interface OfflineOpHandler<P, R> {
  readonly type: string;                                                 // 'changeStatus'
  /** One HTTP call via TaskApiService with Idempotency-Key = op.idempotencyKey and syncRequestContext(). Must not catch. */
  send(op: OutboxOp<P>): Promise<R>;
  /** Pure: the user's intent applied to the local view (null = entity not cached yet, for slice 2 create). */
  applyOptimistic(op: OutboxOp<P>, view: TaskSnapshot | null): TaskSnapshot;
  /** Pure: server truth after 2xx, plus an IdMapping when entityRef.kind === 'temp'. */
  onSuccess(op: OutboxOp<P>, result: R): SuccessOutcome;
  /** Pure: "mine vs server" rows for the conflict dialog (Q10: status, technician; no who/when). */
  describeConflict(op: OutboxOp<P>, current: TaskDetailDto): ConflictField[];
  /** Pure: payload re-based on a newer server version (new rowVersion). */
  rebase(payload: P, current: TaskDetailDto): P;
}

export const OFFLINE_OP_HANDLERS = new InjectionToken<OfflineOpHandler<unknown, unknown>[]>('OFFLINE_OP_HANDLERS');
export function provideOfflineOpHandler(handler: Type<OfflineOpHandler<any, any>>): Provider {
  return [handler, { provide: OFFLINE_OP_HANDLERS, useExisting: handler, multi: true }];
}
```
Why `rebase` exists (beyond the brief's list): two places need "same intent, newer base" and both are generic:
- **Chained ops (US-3.3)**: op 2 for a task was queued with the rowVersion op 1 started from; when op 1 succeeds the server
  bumps the rowVersion, so op 2 would always 409. The engine rebases the *dependents of the op that just succeeded* on its
  result. Not last-write-wins: the base is the user's own previous change, confirmed by the server.
- **"Keep mine" (US-9.2)**: rebase on the 409's `current`, explicitly chosen by the user.

Why no `revert`: the cache keeps `server` and `view` separately; the engine recomputes `view = server` then folds
`applyOptimistic` over the remaining ops of that entity. Discard = remove op(s) + recompute. Handlers stay pure and
testable.

**StatusChangeHandler** (`type = 'changeStatus'`, payload `{ status: TaskStatus; rowVersion: string }`, result
`TaskDetailDto`): `send` -> `firstValueFrom(api.changeStatus(id, payload, op.idempotencyKey))`; `applyOptimistic` sets
`status`; `onSuccess` returns `{ server: result }`; `describeConflict` -> `[Status mine/server, Technician -/server]`;
`rebase` replaces `rowVersion`. Registered in `provide-offline.ts` with `provideOfflineOpHandler(StatusChangeHandler)`.

**TaskApiService** (HTTP stays in `core/*-api.service.ts`):
- `changeStatus(id, dto, idempotencyKey)`: `PUT .../status`, header `Idempotency-Key`, `context: syncRequestContext()`.
  (The convention "no headers by hand" targets auth/correlation headers that interceptors own; this one is per-request data.)
- `getTasks` gains `technicianId`; `getAllTasksForTechnician(technicianId)` walks pages with `pageSize: 100` via `expand`
  until `page * pageSize >= total` (US-2.7).

### 3.5 SyncService (HUMAN-owned) - public API and algorithm

```ts
@Injectable({ providedIn: 'root' })
export class SyncService {
  start(userId: number): Promise<void>;           // acquire lock, subscribe triggers, first drain
  stop(): Promise<void>;                           // release lock, cancel timers (logout)
  enqueue<P>(type: string, entityRef: EntityRef, payload: P): Promise<OutboxOp<P>>;
  syncNow(): void;
  resume(): void;                                  // after re-login as the same user (US-8.5)
  retryFailed(opId: string): Promise<void>;        // Q4
  discardFailed(opId: string): Promise<void>;      // Q4
  resolveConflict(opId: string, choice: 'keepMine' | 'discardMine'): Promise<void>; // delegates to conflict-resolution.ts
  readonly snapshot$: Observable<OutboxSnapshot>;  // { pendingCount, conflicts, failed, byEntity, paused, stillTrying }
}
export type SyncAction = 'success' | 'retry' | 'pause' | 'fail' | 'conflict';
export function classify(httpStatus: number): SyncAction;
export function nextRetryDelayMs(attempt: number, retryAfter: string | null, now: number, random: () => number): number;
```
Dependencies (injected, all fakeable): `Outbox`, `OfflineCache`, `OFFLINE_OP_HANDLERS`, `SyncLock`, `ConnectivityService`,
`CLOCK`, `RANDOM`, `ID_GENERATOR`. It never imports NgRx; `SyncEffects` maps `snapshot$` to actions.

**`classify`** (decision 6, pure):

| Status | Action |
|---|---|
| 200-299 | `success` |
| 0, 408, 429, 500-599 | `retry` |
| 401 | `pause` |
| 409 | `conflict` |
| 400, 403, 404, 422, any other | `fail` (422 is not in decision 6; transition/key-mismatch are permanent) |

**`enqueue`**: `opId = idempotencyKey = ID_GENERATOR()`; `dependsOn` = last not-completed op with the same `entityKey`
(US-3.3); write the op (durable), recompute the entity view with `applyOptimistic`, emit snapshot, trigger a drain. Same path
online and offline (US-3.2).

**Drain** (one at a time, guarded by an in-memory "running" flag; whole queue sequential, which answers the NFR "no burst"):
```
if paused or not online or not lockHeld or now < globalNotBefore: return
blocked = Set<entityKey>()
for op of outbox.all() (seq order):                       // O(n) per pass, Set/Map lookups O(1)
  k = op.entityKey
  if blocked has k: continue                               // per-task ordering (US-7.2)
  if op.status is failed|conflict: blocked.add(k); continue
  if op.dependsOn and outbox has op.dependsOn: blocked.add(k); continue   // US-7.3
  if op.nextAttemptAt > now: blocked.add(k); continue
  handler = registry.get(op.type)  // Map built once from OFFLINE_OP_HANDLERS
  if none: mark failed "No handler for op type '<type>'"; blocked.add(k); continue  // US-7.5
  try:
    result = await handler.send(op)
    { server, idMapping } = handler.onSuccess(op, result)
    transaction(outbox, tasks):
      remove op; cache.putServerTask(server)
      for dep with dependsOn == op.opId: dep.payload = handlerFor(dep).rebase(dep.payload, server)
      if idMapping: outbox.remapEntity(idMapping); cache.remapKey(...)  // remap hook (US-7.6)
      recompute view of k from remaining ops
    connectivity.reportSuccess()
  catch err:
    switch classify(err.status):
      retry:    op.attempts++; op.nextAttemptAt = now + nextRetryDelayMs(...); if 429: globalNotBefore = that time
                if status 0: connectivity.reportNetworkFailure(); stillTrying when attempts >= 10 (Q6); blocked.add(k)
      pause:    paused = true; emit; return                                  // 401, queue kept (US-8.4)
      fail:     op.status = failed; lastError = {status, title, detail, correlationId}; blocked.add(k)
      conflict: op.status = conflict; current = problem.current
                op.conflict = { current, fields: handler.describeConflict(op, current) }
                cache.putServerTask(current); recompute view; blocked.add(k)  // never resent automatically (US-9.6)
schedule timer at min(nextAttemptAt of pending ops)
```

**Backoff**: `base = min(300_000, 2_000 * 2^(attempt-1))`, equal jitter `base/2 + random() * base/2`; if `Retry-After` is
present (seconds or HTTP-date, relative to `CLOCK.now()`), `max(delay, retryAfterMs)` (US-8.3). Cap 5 minutes, never
`failed` for transient errors alone (Q6).

**Triggers**: `start()`, `online` event, after `enqueue`, `outbox.changes$` (ops queued in another tab reach the lock
holder), retry timer, `resume()`.

**Single tab (US-7.4)**: `SyncLock.acquire(name, onAcquired)` with `WebLocksSyncLock` =
`navigator.locks.request('fieldtask-sync-<userId>', () => heldUntilStop)`. Other tabs queue on the lock and take over when
the holder closes. If `navigator.locks` is missing, run unlocked (degraded, logged). Background Sync API not used (US-7.8).

**401 pause and resume**: sync requests carry `SYNC_REQUEST = new HttpContextToken<boolean>(() => false)`; `authInterceptor`
skips its logout and its 403 toast when the token is set (the failed op shows the reason instead). `OfflineSessionCoordinator`
calls `resume()` when a login completes for the same user id (US-8.5).

### 3.6 Conflict resolution (HUMAN-owned) - `conflict-resolution.ts`
- **Keep mine**: `payload = handler.rebase(payload, op.conflict.current)`, **new** `idempotencyKey` (the old key's stored 409
  would otherwise be replayed), `status = pending`, `attempts = 0`, clear `conflict`, drain. A further 409 sets
  `conflict` again; no loop (US-9.5).
- **Discard mine**: remove the op and, transitively, every op whose `dependsOn` chain leads to it (US-9.3); view is
  recomputed from `server` (which already holds `current`).
- Invariant tested: the only code that changes a `conflict` op back to `pending` is `keepMine` (US-9.6).

Failed ops (Q4): `retryFailed` = `pending`, `attempts = 0`, and a **new** idempotency key (the server stored the 4xx under
the old key and would only replay it; a retry is meaningful e.g. for a 403 that became allowed after reassignment).
`discardFailed` = same as discard mine.

### 3.7 ConnectivityService
`online` signal + `online$`: initial `navigator.onLine`, `online`/`offline` window events, `reportNetworkFailure()` (status 0
-> offline) and `reportSuccess()` (any 2xx -> online). No probe endpoint (the API has no `/health`, README).

### 3.8 NgRx `sync` feature (`features/sync/state`)

```ts
interface SyncState {
  online: boolean; pendingCount: number; paused: boolean;                       // required (decision 12)
  conflicts: { entityKey: string; opId: string; fields: ConflictField[] }[];    // required, with dialog data
  failed: { entityKey: string; opId: string; type: string; status: number; detail: string | null; correlationId: string | null }[];
  byEntity: Record<string, 'pending' | 'failed' | 'conflict'>;                  // via entity-indicator.ts precedence
  stillTrying: boolean; updateAvailable: boolean;
}
```
Actions: `ConnectivityActions.onlineChanged`, `SyncEngineActions.snapshotChanged | reset`, `SwActions.updateAvailable`,
`SyncPageActions.keepMineRequested | discardMineRequested | retryFailedRequested | discardFailedRequested |
reloadAppRequested`. Selectors: generated + `selectIndicatorFor(entityKey)` + `selectShowCachedBanner`.
`SyncEffects` maps `ConnectivityService.online$` and `SyncService.snapshot$` to actions and page actions to service calls
(`concatMap`, `catchError` -> notification). `pendingCount` counts every op still in the outbox (pending, failed or conflict:
"not yet completed", US-11.3).

### 3.9 Tasks / task-detail changes (cache-then-network)
- **List** (`TasksEffects.loadTasks$`): if offline enabled, first emit `tasksLoadedFromCache` from `cache.listAssigned()`
  with status/search filters and paging applied in memory (O(n), n = a few hundred), then the network call as today. On
  success: overlay `view` for task keys that have ops (the user sees their pending status, not the server's), `fromCache =
  false`. On status-0 failure with a cache: keep cached rows, `fromCache = true`, no error; with an empty cache: explicit
  empty state (US-2.5). For a technician online, an `assignedRefresh$` effect calls `getAllTasksForTechnician` and
  `cache.replaceAssigned(...)` (US-2.1, 2.6, 2.7).
- **Detail**: cache read first (`taskLoadedFromCache`), then network; success -> `cache.putServerTask(task, {detail: true})`
  (US-2.2) and overlay. Offline and not cached -> `notAvailableOffline` state (US-2.4).
- **Status change UI** (detail page): a select limited to `allowedTargets(...)` (US-3.4); dispatch
  `statusChangeRequested({ status })` -> effect `sync.enqueue('changeStatus', {kind:'server', id}, { status, rowVersion:
  view.rowVersion })` -> re-read the cache view -> `statusChangeQueued({ task })`. Managers get no offline writes (Q14): the
  control is disabled when offline for a manager.
- States `tasks.fromCache` / `taskDetail.fromCache` drive the banner text together with `sync.online` (US-2.3, 2.6).

### 3.10 Conflict dialog and indicators
- `SyncIndicator` (`[entityKey]`): text + icon "Pending sync" / "Sync failed" / "Conflict" from `selectIndicatorFor`; never
  colour alone (US-10.5). Generic: knows nothing about op types (US-10.3).
- `ConflictDialog`: native `<dialog>` with focus trap, heading, a table of `ConflictField` rows (interpolation only), buttons
  "Keep mine" and "Discard mine" with explicit labels (US-9.1, 9.7).
- `FailedOpsPanel`: reason (`detail`), correlation id, "Retry", "Discard" (US-8.6, 8.8); "Still trying to sync" notice
  (Q6).
- `OfflineBanner` in `app.html`: `role="status"`, "Offline - showing cached data", "Sync paused - log in again", and the SW
  update prompt (US-14.1, 14.2).

### 3.11 PWA and feature flag
- `ng add @angular/pwa` (adds `@angular/service-worker`, `ngsw-config.json`, `manifest.webmanifest`, icons).
- `ngsw-config.json`: `assetGroups` only - `app` (prefetch: `/index.html`, `/*.css`, `/*.js`, `/favicon.ico`,
  `/manifest.webmanifest`) and `assets` (lazy: `/icons/**`). **No `dataGroups`**: API responses are never cached by the SW
  (US-1.4, US-13.2); the API is also cross-origin, which the Angular SW passes through.
- `provideServiceWorker('ngsw-worker.js', { enabled: environment.offline.enabled && !isDevMode(),
  registrationStrategy: 'registerWhenStable:30000' })`.
- `environment*.ts`: `offline: { enabled: boolean; staleDbPurgeDays: number }`. Flag off: in-memory repositories (no
  IndexedDB opened, US-1.2), no SW registration, and an initializer unregisters existing registrations and deletes `ngsw:*`
  caches (US-1.3). Emergency path documented in README: ship Angular's `safety-worker.js` as `ngsw-worker.js`.
- Update prompt (Q11): `SwUpdate.versionUpdates` `VERSION_READY` -> `updateAvailable` -> banner "New version available -
  Reload"; never auto-reload. Reload is safe for the outbox (durable).
- The SW does not run under `ng serve`; manual checks use a production build served by the existing nginx container.
- `nginx.conf`: `Cache-Control: no-cache` for `index.html`, `ngsw.json`, `ngsw-worker.js`; long cache for hashed bundles.

### 3.12 Session, logout and per-user isolation
- `AuthService` stores `{ token, username, role, userId, technicianId }`; a stored session without `userId` (pre-upgrade) is
  treated as logged out. Exposes `userId` / `technicianId` signals.
- **Code conflict**: `authInterceptor` calls `auth.logout()` on any 401. With "logout deletes the database" that would wipe a
  queue whenever an online request meets an expired token. Split: `logout()` = user-initiated (warn + delete DB);
  `expireSession()` = interceptor 401 (clear token, keep DB, navigate to login). Same user logs back in -> resume
  (Q13, US-8.5); different user -> their own DB (Q12).
- Logout (Q5, US-6.2, 6.5): if `pendingCount > 0`, `ConfirmDialog` "N changes have not been synced and will be lost" (also
  offline); then `sync.stop()`, close and `Dexie.delete('fieldtask-<id>')`, remove registry entry, `auth.logout()`,
  `SyncEngineActions.reset` (US-11.5), navigate to `/login`.
- `OfflineSessionCoordinator` reacts to the `userId` signal: open `fieldtask-<id>` and `start(id)`; `null` -> `stop()`.
  The app only ever constructs the current user's DB name (US-6.3).

### 3.13 Q12 - stale database purge (human picks at Gate 1)
A user whose token expired offline leaves `fieldtask-<A>` on the device (accepted). How long may it linger?

| Option | How | Pro | Con |
|---|---|---|---|
| **A. Age-based purge (recommended), N = 7 days** | `localStorage['fieldtask.offline.dbs'] = { userId: lastUsedAt }` (ids and timestamps only). On app start and login, delete DBs of *other* users with `lastUsedAt < now - N days`. N from `environment.offline.staleDbPurgeDays`. | Bounded exposure on shared devices; covers a long weekend offline; no need to open another user's DB | A's unsynced ops older than N days are lost silently |
| B. Purge on different-user login (N = 0) | Same registry; delete every other user's DB when someone else logs in | Strongest isolation, simplest | Shared device hand-over loses A's queue immediately |
| C. Never purge automatically | Only A's own logout deletes; add "Clear offline data on this device" on the login page | Never loses A's work | Unbounded lingering of cached task data |

Recommendation **A with N = 7**: longer than the 24 h idempotency retention, so note that ops replayed after 24 h rely on the
`rowVersion` check (status changes are safe; slice 2 create is not, see risks).

### 3.14 AI suggest (US-13)
No prompt, schema or validator change (ai-feature-quality: nothing to evaluate). `SuggestTaskPage` reads
`sync.online`; offline, the submit button is disabled with "AI suggestions need a connection" and nothing is queued
(US-13.1). `/suggest` gets no `[Idempotent]` and the SW caches no API responses (US-13.2).

---

## 4. Testing

### 4.1 `createOfflineTestBed(options?)` (`core/offline/testing/offline-test-bed.ts`)
Configures `TestBed` and returns handles:
- `fake-indexeddb/auto` (in the Vitest setup file) and a unique DB name per test.
- `clock` (`now`, `advance(ms)`) bound to `CLOCK`; `vi.useFakeTimers()` driven by the same clock; `RANDOM = () => 0.5`;
  `ID_GENERATOR` = `op-1`, `op-2`, ...
- `http`: `provideHttpClient(withInterceptors([correlationIdInterceptor, authInterceptor]))` +
  `provideHttpClientTesting()`, wrapped by `api.expect(method, url).respond(status, body?, headers?)` /
  `.networkError()`, so tests prove the real interceptors and headers.
- `lock: FakeSyncLock` (`grant()`, `revoke()`, two-tab simulation), `connectivity: FakeConnectivity` (`goOffline()`,
  `goOnline()`), `auth` stub with a user id.
- `handlers`: defaults to the real registry; `options.extraHandlers` adds e.g. `FakeNoteHandler`.
- `cache`, `outbox`, `sync` (real `SyncService`), `flush()` = run timers + settle promises.

### 4.2 `runOfflineHandlerContract(name, setup)` - cases
`setup` supplies `{ handlerType, entityRef, payload, viewFixture, successResponse, conflictCurrent, expectRequest }`.
1. `type` is non-empty and unique in `OFFLINE_OP_HANDLERS`.
2. `send` makes exactly one request with the expected method and URL, `Idempotency-Key === op.idempotencyKey`,
   `SYNC_REQUEST` true, and an `X-Correlation-Id`.
3. `send` rejects with the unchanged status for 0, 400, 401, 403, 404, 409, 422, 429, 500, 503 (no own retries, no catch);
   a 401 does not log the user out (interceptor exemption).
4. `send` has no side effects on cache or outbox.
5. `applyOptimistic` is pure (input not mutated, deterministic) and returns a view.
6. `onSuccess` returns `server` with the response's rowVersion; `idMapping` only when `entityRef.kind === 'temp'`.
7. `describeConflict` returns at least one field; every value is a plain string.
8. `rebase` takes the server rowVersion, keeps the rest of the payload, does not mutate.
9. Payload survives a structured-clone / JSON round trip (storable in IndexedDB).
10. Through the engine with the test bed: success removes op and updates cache; 503 retries with the **same** key; 409 ->
    conflict with fields; 400 -> failed with `detail` and `correlationId`; 401 -> paused, op kept.
Cases 1-9 pass as soon as a handler is written; case 10 is red until H1 is done.

### 4.3 Extensibility test (`sync.extensibility.spec.ts`, US-12.1/12.4)
Register `FakeNoteHandler` (`type: 'fakeNote'`, `PUT /tasks/{id}/fake-note`) via `extraHandlers`. Queue: changeStatus T1,
fakeNote T1, fakeNote T2, changeStatus T3. Script: T1 status 200 then fakeNote 503 then 200 (retry, same key); T2 409
(conflict, T1/T3 unaffected); T3 400 (failed). Assert per-op outcomes, indicators by entity, and one `IdMapping` path: a
fakeNote with `entityRef.kind = 'temp'` whose success returns a mapping rewrites a dependent op's `entityRef`. Also runs
`runOfflineHandlerContract` against `FakeNoteHandler`, proving the suite itself is handler-agnostic. "No change to
`sync.service.ts`" (US-12.3) is checked in review (`git diff --stat` on that file in slices 2-3).

### 4.4 Manual ACs (production build in the nginx container, Chrome DevTools)
US-1.1, US-1.3, US-1.4, US-7.4 (two real tabs), US-9.7, US-10.5, US-13.2 (SW part), US-14.3. Code-review ACs: US-4.6,
US-5.8, US-5.9, US-7.8, US-12.2, US-12.3. Everything else is xUnit or Vitest (section 6 maps them).
CI runs only API tests today (testing-strategy note): web tests run locally until CI is extended.

---

## 5. Security

### 5.1 STRIDE

| Flow | Threat | Mitigation | Status |
|---|---|---|---|
| Browser -> API | **S**: replaying another user's idempotent response by guessing their key | Key scope is `(UserId, Key)` with `UserId` from the validated JWT `sub`, never from headers/body; test US-5.5 | Designed |
| Browser -> API | **S**: old token without `sub` | `[Idempotent]` returns 401 "log in again"; status endpoint needs `technicianId` for technicians | Designed |
| Browser -> API | **T**: same key, altered body (e.g. other task id, other status) | SHA-256 over method + path + body; mismatch -> 422 | Designed |
| Browser -> API | **T**: client bypasses transition rules | Server `TaskStatusTransitions` + ownership are authoritative; client rules are UX | Designed |
| Browser -> API | **T**: lost update from offline replay | `RowVersion` on every status write, 409 with `current`, explicit user choice; no silent last-write-wins | Designed |
| API | **R**: who changed status | Structured log with user id, task id, from/to, correlation id; replays and conflicts logged. No audit table (Q10) | Gap accepted |
| API -> SQL | **I**: stored responses leak secrets | Bodies are `TaskDetailDto` / ProblemDetails only; no tokens; key table not exposed by any endpoint | Designed |
| API | **I**: 409 `current` reveals data | Same data `GET /tasks/{id}` already returns to any authenticated user | Accepted |
| Browser storage | **I**: IndexedDB not encrypted; XSS can read it | Out of scope (encryption); Angular escaping only, no `innerHTML`/`bypassSecurityTrust*` on cached or conflict text; no JWT/password in IndexedDB; JWT stays in `localStorage` as today (same XSS exposure) | Accepted risk |
| Browser storage | **I**: shared device, next user reads previous user's cache | Per-user DB name, `meta.owner` check, delete on logout, Q12 purge | Designed (Q12 open) |
| SW | **I**: API responses cached by SW for the next user | No `dataGroups`; manual check US-1.4 | Designed |
| Browser -> API | **D**: retry storm after reconnect | Sequential drain, exponential backoff + jitter, 5-minute cap, `Retry-After` honoured, single tab via Web Locks | Designed |
| API -> SQL | **D**: idempotency table growth via many keys | 24 h expiry, hourly batch purge, key length 64, response cap 64 KB. No rate limit on the status endpoint (not required) | Residual risk |
| API | **D**: crashed request pins a key | Lease (`LockedUntil`, 30 s) then takeover | Designed |
| API | **E**: technician changes others' tasks | Resource-level ownership check in the service, at sync time too (403 -> failed op) | Designed |
| API | **E**: stale `technicianId` claim after the user-technician link changes | Valid up to 8 h (same as role today); README "no refresh tokens" gap | Accepted risk |
| SPA | **E**: sync 401 no longer logs out | Only requests marked `SYNC_REQUEST`; ordinary requests keep 401 handling (`expireSession`) | Designed (Q15) |

### 5.2 Review notes
- Cached data and conflict fields are untrusted text: interpolation only. Reviewer greps the new UI for `innerHTML`.
- Authorization on replay: a replay returns only what that same user already received; it never re-runs authorization, and
  it never changes data, so a replay after reassignment cannot escalate.
- `Idempotency-Key` value is validated (length/charset) before it is logged or stored (log injection).
- Migrations: `Program.cs` runs `db.Database.Migrate()` on startup, so **starting the API applies both migrations to the
  database it points at**. Per CLAUDE.md, that needs human approval for any real DB.
- Dependencies: run `npm audit --omit=dev` after adding packages; `dotnet list ... --vulnerable` unchanged (no new NuGet).

---

## 6. Infra
- No new secrets; no Bicep changes. New non-secret config section `Idempotency` in `appsettings.json` (defaults in code
  too).
- `web/fieldtask-web/nginx.conf`: cache headers for SW files (task B15).
- CI unchanged; noting web tests are not in CI. Deploy stays gated (`DEPLOY_ENABLED`); local-only for now.

### New packages (need human approval)
| Package | Where | Why |
|---|---|---|
| `dexie` (^4) | dependency | IndexedDB with versioned schema upgrades, transactions across stores, `liveQuery` (cross-tab change notification for the lock holder) |
| `@angular/service-worker` (^22.1, match core) | dependency, via `ng add @angular/pwa` | app shell offline (decision 1), `SwUpdate` prompt |
| `@angular/pwa` | schematic only (`ng add`) | generates manifest, icons, `ngsw-config.json`; not a runtime dependency |
| `fake-indexeddb` | devDependency | IndexedDB in jsdom for Vitest (requirements name it) |
No uuid library (`crypto.randomUUID`), no Web Locks polyfill, no NuGet packages.

---

## 7. Alternatives considered
- **SW `dataGroups` for API caching** - rejected: not per-user, caches authenticated responses across users, contradicts
  US-1.4.
- **localStorage outbox** - rejected: 5 MB, synchronous, no transactions or indexes.
- **Background Sync API** - out of scope; not in Safari/Firefox.
- **Coalescing status ops per task** - rejected: US-3.3 requires ordered, chained ops.
- **Parallel sync across tasks** - rejected: bursts against rate limits; sequential is simpler and fast enough here.
- **Idempotency in middleware** - rejected for an opt-in resource filter (no pipeline change, per-action).
- **One transaction around claim + action** - rejected: slice 2's create calls Gemini inside the action.
- **409 for "key in progress"** (IETF draft) - rejected in favour of 429 + `Retry-After` because our 409 means "conflict".
- **Client GET after 409** - rejected: race and an extra round trip; `current` in the 409 body.
- **Server-side merge / last-write-wins** - rejected by decision 7.
- **Generic entity store in Dexie** - rejected (YAGNI); `tasks.key` as a string is the only future-proofing, so slice 2 temp
  ids need no schema change.

---

## 8. Ownership
The **human** writes `core/offline/sync.service.ts` (enqueue, registry loop, `classify`, backoff, per-task blocking,
`dependsOn`, dependents rebase, temp-id remap hook, 401 pause/resume, triggers), `WebLocksSyncLock` in `sync-lock.ts`, and
`core/offline/conflict-resolution.ts`. Agents create only compiling interfaces/stubs (methods throw
`Error('Not implemented - human task H1/H2')`) and **failing** Vitest specs for them (B7, B8). Everything else is built
against the `SyncService` public API and mocks it in unit tests.
(Changed by Amendment 2026-12-26 at the end of this document.)

---

## 9. Task list

Tags: `[backend]`, `[frontend]`, `[infra]`, `[human]`. Every agent task includes its tests ("done" = build + tests pass, run
for real). ACs are by `US-x.y`.

### Slice 1a - backend (independent of 1b)

| ID | Tag | Task | Depends on | Files | ACs |
|---|---|---|---|---|---|
| A1 | [backend] | Test support: mutable `FakeClock` (`Advance`), `AuthApiFactory` login helper and `IClock` override hook | - | `Tests/TestSupport/FakeClock.cs`, `AuthApiFactory.cs` | enabler (US-5.6) |
| A2 | [backend] | User <-> Technician link, filtered unique index, seed backfill (bruno, chidi), migration `AddUserTechnicianLink` | - | `Domain/Entities/User.cs`, `Data/FieldTaskDbContext.cs`, `Data/DbSeeder.cs`, `Migrations/*`, new `UserTechnicianLinkTests.cs` | US-6.6 (server), Q1 |
| A3 | [backend] | JWT `sub` + `technicianId`, `IClock` expiry, `LoginResultDto(UserId, TechnicianId)`, `Auth/UserClaims.cs` | A2 | `Services/IJwtTokenService.cs`, `JwtTokenService.cs`, `Controllers/AuthController.cs`, `Dtos/AuthDtos.cs`, new `Auth/UserClaims.cs`, `AuthEndpointTests.cs` | US-6.6 |
| A4 | [backend] | `GET /tasks?technicianId=`, stable ordering, `RowVersion` on `TaskListItemDto` | - | `Controllers/TasksController.cs`, `Services/ITaskService.cs`, `TaskService.cs`, `Dtos/TaskDtos.cs`, `TaskServiceTests.cs` | US-2.1, US-2.7 (server), US-3.1 (rowVersion source) |
| A5 | [backend] | Shared 409 helper with `current`; refactor assign to use it | A4 | new `Controllers/ConflictResults.cs`, `TasksController.cs`, `ITaskService.cs`, `TaskService.cs`, new `ConflictResultsTests.cs` | US-4.2 (helper), decision 10 |
| A6 | [backend] | `PUT /tasks/{id}/status`: DTO, `TaskStatusTransitions`, `TaskActor`, `ChangeStatusOutcome`, service, controller, `.http` | A3, A5 | `Dtos/TaskDtos.cs`, new `Domain/TaskStatusTransitions.cs`, `ITaskService.cs`, `TaskService.cs`, `TasksController.cs`, `FieldTask.Api.http`, new `ChangeStatusServiceTests.cs`, `ChangeStatusEndpointTests.cs` | US-4.1-4.7 |
| A7 | [backend] | `IdempotencyRecord` entity + config, migration `AddIdempotencyRecords`, `IIdempotencyStore`/`IdempotencyStore`, options | A1, A2 | new `Domain/Entities/IdempotencyRecord.cs`, `Data/FieldTaskDbContext.cs`, `Migrations/*`, new `Idempotency/IIdempotencyStore.cs`, `IdempotencyStore.cs`, `IdempotencyOptions.cs`, `appsettings.json`, new `IdempotencyStoreTests.cs` | US-5.2, 5.5, 5.6, 5.7, 5.9 |
| A8 | [backend] | `[Idempotent]` attribute + resource filter + replay result; DI; CORS exposes `Idempotency-Replayed`; apply to status endpoint | A3, A6, A7 | new `Idempotency/IdempotentAttribute.cs`, `IdempotencyFilter.cs`, `StoredResponseResult.cs`, `Program.cs`, `TasksController.cs`, new `IdempotencyEndpointTests.cs` (+ test-only controller) | US-5.1, 5.3, 5.4, 5.7, 5.8, 5.10, US-13.2 (attribute absent), US-13.3 |
| A9 | [backend] | `IdempotencyCleanupService` (hosted, batched purge) | A7, A8 (Program.cs) | new `Idempotency/IdempotencyCleanupService.cs`, `Program.cs`, `IdempotencyStoreTests.cs` | US-5.6 (cleanup), NFR cleanup |
| A10 | [backend] | README: pipeline list incl. rate limiter, idempotency filter position, "Idempotency" and "Status endpoint" sections; `.http` samples | A8, A9 | `README.md`, `FieldTask.Api.http` | US-4.6, US-5.8 (review evidence) |

Parallel start: A1, A2, A4. Sequential (shared files): A4 -> A5 -> A6 -> A8 (`TasksController`, `TaskService`,
`ITaskService`, `TaskDtos`); A2 -> A7 (`FieldTaskDbContext`, model snapshot); A8 -> A9 (`Program.cs`); A6 -> A10
(`FieldTask.Api.http`). A3 may run in parallel with A4-A5 and A7.
Gate before 1b: human runs `dotnet test` against SQL Server and approves the two migrations.

### Slice 1b - frontend (starts after 1a is reviewed)

| ID | Tag | Task | Depends on | Files | ACs |
|---|---|---|---|---|---|
| B1 | [infra] | **Needs package approval.** `npm i dexie`, `npm i -D fake-indexeddb`, `ng add @angular/pwa`; Vitest setup file importing `fake-indexeddb/auto` | - | `package.json`, `package-lock.json`, `angular.json`, `ngsw-config.json`, `public/manifest.webmanifest`, `public/icons/*`, `src/index.html`, `src/app/app.config.ts`, new `src/test-setup.ts` | enabler |
| B2 | [frontend] | Env flag `offline {enabled, staleDbPurgeDays}`, `OFFLINE_ENABLED`, `core/clock.ts` tokens, models (list `rowVersion`, `ChangeTaskStatusDto`, login `userId`/`technicianId`), `status-transitions.ts` + spec | - | `environments/*.ts`, new `core/offline/offline.config.ts`, new `core/clock.ts`, `core/models/task.models.ts`, `core/auth/auth.models.ts`, new `core/models/status-transitions.ts` | US-3.4 (rules), US-6.6 |
| B3 | [frontend] | `AuthService` (userId, technicianId, `expireSession()` vs `logout()`, legacy session = logged out), `SYNC_REQUEST` token, interceptor exemption for 401/403 | B2 | `core/auth/auth.service.ts`, `auth.interceptor.ts`, new `core/offline/sync-http-context.ts`, specs | US-8.4 (interceptor), US-6.6, US-1.5 |
| B4 | [frontend] | Dexie DB (versions, owner check, versionchange), `OfflineDbManager` (per-user open/delete, registry, Q12 purge), `OfflineCache`, `Outbox`, in-memory store, quota handling + specs | B1, B2 | new `core/offline/db/*`, `offline-cache.ts`, `outbox.ts`, `in-memory-offline-store.ts` | US-6.1, 6.3, 6.4, US-3.5 (durability), US-9.4 (persistence), NFR quota, Q12 |
| B5 | [frontend] | Handler contract types + token + `provideOfflineOpHandler`; `SyncLock` interface; test kit: `createOfflineTestBed`, `runOfflineHandlerContract`, `FakeNoteHandler`, fakes | B4 | new `core/offline/ops/offline-op-handler.ts`, `sync-lock.ts` (interface only), `testing/*` | US-12.2 |
| B6 | [frontend] | `TaskApiService.changeStatus` / `technicianId` / `getAllTasksForTechnician`; `StatusChangeHandler` + contract spec; create `provide-offline.ts` with its registration line | B3, B5 | `core/task-api.service.ts`, new `ops/status-change.handler.ts` (+spec), new `core/offline/provide-offline.ts` | US-12.4, US-2.7 (client), US-3.1 (request) |
| B7 | [frontend] | `SyncService` stub (public API compiles, throws), `classify` / `nextRetryDelayMs` stubs; **failing** specs: engine, classify, backoff, extensibility | B5 | new `core/offline/sync.service.ts` (stub), `sync.service.spec.ts`, `sync-classify.spec.ts`, `sync.extensibility.spec.ts` | specs for US-3.2, 3.3, 3.5, 7.1-7.7, 8.1-8.7, 8.9, 9.4, 12.1, 12.3 |
| H1 | [human] | Implement `sync.service.ts` and `WebLocksSyncLock` until B7 specs pass (see Amendment 2026-12-26: partly agent-written, human-approved) | B6, B7 | `core/offline/sync.service.ts`, `sync-lock.ts` | US-3.2, 3.3, 3.5, 7.1-7.7, 8.1-8.7, 8.9, 12.1 |
| B8 | [frontend] | `conflict-resolution.ts` stub + **failing** specs (keep mine: rebase + new key; discard chain; re-409 shows again; no resend without choice; failed retry/discard) | B7 | new `core/offline/conflict-resolution.ts` (stub), `conflict-resolution.spec.ts` | specs for US-9.2, 9.3, 9.5, 9.6, US-8.8 (actions) |
| H2 | [human] | Implement `conflict-resolution.ts` and wire `resolveConflict` / `retryFailed` / `discardFailed` | B8, H1 | `core/offline/conflict-resolution.ts`, `sync.service.ts` | US-9.2, 9.3, 9.5, 9.6, US-8.8 |
| B9 | [frontend] | `ConnectivityService`; NgRx `sync` feature (state, actions, reducer, selectors, effects); `entity-indicator.ts`; `OfflineSessionCoordinator`; register at root | B4, B6, B7 (API only) | new `core/offline/connectivity.service.ts`, `entity-indicator.ts`, `offline-session.coordinator.ts`, new `features/sync/state/*`, `app.config.ts`, `provide-offline.ts` | US-11.1-11.5, US-10.2, US-14.1, US-8.5 (trigger), US-7.1 (trigger) |
| B10 | [frontend] | Tasks list/detail: cache-then-network, assigned refresh (all pages), overlay, `fromCache`, not-available-offline and empty states, status change control + enqueue, manager offline writes disabled | B6, B9 | `features/tasks/state/*`, `task-list-page/*`, `task-detail-page/*` | US-2.1-2.7, US-3.1, 3.2, 3.4 |
| B11 | [frontend] | Sync UI: `OfflineBanner` (`role="status"`, paused, update prompt), `SyncIndicator`, `ConflictDialog`, `FailedOpsPanel`, still-trying notice | B9, B10 | new `features/sync/ui/*`, `app.html`, `app.ts`, `task-list-page.html`, `task-detail-page.html` | US-2.3 (banner), US-8.6, 8.8 (UI), US-9.1, 9.7, US-10.1, 10.3, 10.4, 10.5, US-14.1, 14.2 |
| B12 | [frontend] | PWA: `ngsw-config.json` (assetGroups only), `provideServiceWorker` gated by flag, flag-off = in-memory store + unregister SW + clear `ngsw:*`, `SwUpdate` -> `updateAvailable` | B1, B9 | `ngsw-config.json`, `angular.json`, `app.config.ts`, `provide-offline.ts` | US-1.1-1.4, US-13.2 (SW), US-14.3 |
| B13 | [frontend] | Logout flow: `ConfirmDialog` with unsynced count, stop sync, delete DB, reset sync state; Q12 purge on start/login | B3, B4, B9, B11 | `app.ts`, `app.html`, `offline-session.coordinator.ts`, new `features/sync/ui/confirm-dialog/*` | US-6.2, 6.5, US-11.5, Q12 |
| B14 | [frontend] | Suggest page disabled offline with explanation | B9 | `features/tasks/suggest-task-page/*` | US-13.1 |
| B15 | [infra] | nginx cache headers for `index.html`, `ngsw.json`, `ngsw-worker.js`; immutable hashed bundles | B12 | `web/fieldtask-web/nginx.conf` | US-1.1, 1.3 (support) |
| B16 | [frontend] | README "Offline mode" section (architecture, kill switch, safety worker, manual check steps) | B12, B13 | `README.md` | review evidence |

Parallel start: B1 and B2. Sequential (shared files): B2 -> B3 (`auth.models.ts`); B6 -> B9 -> B12 (`provide-offline.ts`,
B9/B12 also `app.config.ts`, which B1's `ng add` touches first); B10 -> B11 (page templates); B11 -> B13 (`app.html`,
`app.ts`); B9 -> B13 (`offline-session.coordinator.ts`); B7 -> H1 -> H2 (`sync.service.ts`); B8 -> H2. B10, B11, B13, B14
use a mocked `SyncService` and can proceed before H1/H2 land; end-to-end behaviour (contract case 10, extensibility spec)
turns green only after H1/H2.

AC coverage: all 84 ACs appear above; manual and review-only ACs are listed in 4.4.

---

## 10. Gate 1 - decisions and risks

Decisions:
1. **Add `RowVersion` to `TaskListItemDto`** (needed for US-3.1 on list-cached tasks). Recommended: yes.
2. **409 body includes `current`** server task. Recommended: yes.
3. **"Key still in progress" -> 429 + `Retry-After: 1`**, not 409. Recommended: yes.
4. **Check order 404 -> 403 -> 409 -> 422**, and the client treats 422 as `failed` (decision 6 does not list 422).
5. **Manager sets `Assigned` on an unassigned task**: recommended 422 (keeps "Assigned implies a technician"); or allow as
   literally "any status".
6. **401 on ordinary requests keeps the DB** (`expireSession`), only user logout deletes it. Recommended: yes.
7. **Fix `JwtTokenService` to use `IClock`** while touching it. Recommended: yes.
8. **Q12 purge**: A (7 days, recommended), B (on different-user login) or C (never automatic).
9. **`offline.enabled` in production**: recommended `false` until the manual checks pass; `true` in development.
10. **Approve packages**: `dexie`, `@angular/service-worker` (via `@angular/pwa`), `fake-indexeddb` (dev).
11. **Approve migrations** `AddUserTechnicianLink`, `AddIdempotencyRecords` (they apply automatically when the API starts).

Risks:
- Slice 2 (create) has no `rowVersion`: a create replayed after the 24 h key retention would duplicate. Slice 2 must
  revisit retention or add a client-generated id on the server.
- Safari may evict script-written storage for sites not installed as a PWA after 7 days without use; optional
  `navigator.storage.persist()`.
- `technicianId` claim can be stale for up to 8 h after a link change (no refresh tokens).
- Web tests do not run in CI yet.
- Tokens issued before 1a deploys lack `sub`: users must log in again.

## Gate 1 decisions (human, 2026-12-23): APPROVED
All Gate 1 items are approved as recommended:
1. Add `RowVersion` to `TaskListItemDto`.
2. The 409 body includes `current` (the server's current task).
3. A key that is still being processed returns 429 + `Retry-After: 1` (not 409).
4. Check order 404 -> 403 -> 409 -> 422; the client treats 422 as failed.
5. A Manager setting Assigned on a task with no technician gets 422.
6. A 401 on a normal request calls `expireSession()` and keeps the offline database; only an explicit logout deletes it.
7. `JwtTokenService` uses `IClock` instead of `DateTime.UtcNow`.
8. Q12: option A, age-based purge after 7 days (configurable).
9. `offline.enabled` is false in production until the manual checks pass.
10. Packages approved: `dexie` ^4, `@angular/service-worker` (via `ng add @angular/pwa`), `fake-indexeddb` (dev only).
11. Migrations `AddUserTechnicianLink` and `AddIdempotencyRecords` are approved as code. Applying them to any non-test database (e.g. via `dotnet run`) still needs human approval.
12. Added at Gate 1: `IdempotencyFilter` pushes `IdempotencyKey` into the Serilog `LogContext` for the whole request (not only on replay), so all attempts of one operation can be correlated in logs.

## Amendment (human-approved, 2026-12-26): H1 ownership
Approved by the human; this changes the ownership in section 8 and the H1 row of the task table. Design and specs are unchanged.
- The human wrote `classify` and `nextRetryDelayMs` (59/59 `sync-classify.spec.ts`).
- At the human's explicit request, agents wrote engine slice 1 (`snapshot$`, `start`/`stop`, `enqueue`, view recompute) and
  slice 2 (drain, triggers, timers, retries, 401 pause/resume, conflicts, `syncNow`, `resume`). Each slice was verified by
  the orchestrator against the unchanged B7 specs and by the human in the browser (offline change -> pending -> synced).
- The B7/B8 specs were not edited to make the code pass.
- Remaining: `retryFailed` / `discardFailed`, `WebLocksSyncLock` (H1) and `conflict-resolution.ts` (H2). The human decides
  per task who writes them; any agent-written part is recorded here and needs the human's approval like the slices above.
- 2026-12-26: the human assigned `retryFailed` / `discardFailed` and `WebLocksSyncLock` to an agent.
