# Security review: offline mode, slice 1a (backend)

- Date: 2026-12-25, branch `feature/offline-indexeddb`, uncommitted working tree (scope: `api/`, `README.md`)
- Reviewer: security-reviewer agent (read-only review; no code changed)
- Inputs: `git diff`, new files under `api/FieldTask.Api/{Auth,Idempotency}`, `docs/design/offline-indexeddb.md` (incl. 5.1 STRIDE and Gate 1 decisions), `docs/requirements/offline-indexeddb.md`, `docs/adr/0001-offline-sync.md`
- Checks run: `dotnet build api/FieldTask.slnx` (succeeded, 0 warnings); `dotnet list api/FieldTask.slnx package --vulnerable --include-transitive` (no vulnerable packages in either project); secret grep over `api/` and the diff (none; the only key is the test-only `AuthApiFactory.TestSigningKey`). Tests were not run (that is the test phase).

Severity: **Blocker** = Critical/High (blocks release), **Should-fix** = Medium, **Nit** = Low.

## Summary

| Severity | Count |
|---|---|
| Blocker | 1 |
| Should-fix | 3 |
| Nit | 7 |

**Release blocked: yes** (B1).

---

## Blocker

### B1. The status endpoint's ownership check can be bypassed through `PUT /tasks/{id}/assign`, which any authenticated user can call
- **Where:** `api/FieldTask.Api/Controllers/TasksController.cs:54-57` (no policy on `AssignTask`, only the class-level `[Authorize]` at :15), and the new control at `api/FieldTask.Api/Services/TaskService.cs:153-158`.
- **Evidence:** `ChangeStatusAsync` returns 403 unless `task.TechnicianId == actor.TechnicianId` (requirements Q2/Q3, STRIDE row "**E**: technician changes others' tasks: Designed"). But `AssignTask` has no `ManagerOnly` policy. The requirements doc already says so: "including assign, is open to any authenticated user" (`docs/requirements/offline-indexeddb.md:29`). A technician can therefore:
  1. `PUT /api/v1/tasks/{victimTaskId}/assign` with `{ technicianId: <own id>, rowVersion }` (rowVersion from `GET /tasks/{id}` or the list, which now returns it).
  2. `PUT /api/v1/tasks/{victimTaskId}/status` with `Done`, which passes the ownership check.
  The authorization rule this slice adds can be bypassed in two requests. The bypass also removes the task from its real technician without any trace except the normal assign log line. The assign gap existed before, but this slice is the first to depend on ownership as a security boundary, so the gap now defeats a control this slice ships.
- **Fix:** add `[Authorize(Policy = "ManagerOnly")]` to `AssignTask`, plus an endpoint test (technician -> 403 on assign). If technicians are meant to be able to self-assign, limit them to unassigned `Open` tasks assigned to themselves (service-level check), and record that decision in the design. Update the STRIDE row to match.

---

## Should-fix

### S1. No request-size limit before the idempotency filter hashes and buffers the body
- **Where:** `api/FieldTask.Api/Idempotency/IdempotencyFilter.cs:185-198` (`EnableBuffering()`, then reads the whole body); `api/FieldTask.Api/Controllers/TasksController.cs:88-97` (no `[RequestSizeLimit]`).
- **Evidence:** The filter reads the whole request body before model binding. The only limit is Kestrel's default `MaxRequestBodySize` of about 30 MB. `EnableBuffering` spills anything over 30 KB to a temp file. A valid status body is about 60 bytes. Any authenticated user can make the server read, hash and write to disk 30 MB per request, and the status endpoint has no rate limit (S2).
- **Fix:** put `[RequestSizeLimit(4096)]` on `ChangeStatus`. Its filter is an authorization-stage filter, so it runs before the resource filter. Also make the filter defensive for future `[Idempotent]` actions: reject `Content-Length` over a configured `Idempotency:MaxRequestBytes` with 413, and cap the read loop.

### S2. Record growth: each request with a fresh key inserts a row, there is no per-user rate limit, and 4xx outcomes are stored
- **Where:** `api/FieldTask.Api/Idempotency/IdempotencyStore.cs:128-146` (insert per new key), `IdempotencyFilter.cs:150-162` (2xx and 4xx stored, body up to 64 KB in `nvarchar(max)`), `TasksController.cs:88` (no `[EnableRateLimiting]`).
- **Evidence:** A row is created for every request that has a new key. This includes 400/403/404 responses for task ids the user cannot touch, so they don't need a real task. Rows live 24 h. A 409 stores the full `TaskDetailDto` including notes, so rows can reach several KB. The design accepts this as "Residual risk", but nothing bounds it except request throughput. One compromised or scripted account can grow the table by millions of rows a day, and the hourly purge then deletes in 1,000-row batches.
- **Fix:** add a per-user token-bucket policy for `[Idempotent]` endpoints in `RateLimiting/` (the infrastructure already exists, e.g. 60/min with burst 20; the sequential sync engine fits within that) and apply it to `ChangeStatus`. The limiter is middleware, so its 429 never creates a record. Optionally, cap active records per user in `TryBeginAsync` (count check -> 429).

### S3. Lease takeover is not fenced, so a late `Complete`/`Abandon` from the original holder acts on the takeover's claim (open item 2)
- **Where:** `api/FieldTask.Api/Idempotency/IdempotencyStore.cs:82-88` (takeover keeps the same `Id`), `:95-102` and `:105-108` (`CompleteAsync`/`AbandonAsync` filter only on `Id` and `StatusCode == null`); `IdempotencyFilter.cs:145`, `:155`; `IdempotencyOptions.cs:17` (`LeaseSeconds = 30`).
- **Evidence:** Request A is slow but still alive. After 30 s, B takes over the same record id and runs the action. A then fails, and `AbandonAsync(id)` deletes B's claim while B is still running. A third retry C then inserts a new claim and executes at the same time as B. Alternatively, A completes and B's action also runs, so the action executes twice. The 30 s lease equals SqlClient's default 30 s command timeout, so a request stuck on a lock can reach the takeover window. **Ruling:** for the status endpoint today, the effect is limited to a spurious 409, because the `RowVersion` check stops a double apply (README "Known window"). It must be fixed before `[Idempotent]` goes on an endpoint without optimistic concurrency, such as `POST /tasks`, which the README lists as the next candidate. It does not block 1a.
- **Fix:** add a fencing token. Add a `ClaimToken uniqueidentifier` column (new migration), set it on insert and on takeover, return it in `IdempotencyBegin.Started`, and add `AND ClaimToken = @token` to the `WHERE` of `CompleteAsync`/`AbandonAsync`. Also make the lease clearly longer than the longest request (e.g. 120 s), or set a request/command timeout below the lease.

---

## Nit

### N1. `Key` uses the database's default collation, which is usually case-insensitive (open item 1)
- **Where:** `api/FieldTask.Api/Data/FieldTaskDbContext.cs:58`; migration `20261225164433_AddIdempotencyRecords.cs` (regenerated; originally reviewed as `20261225085456_...`) (`varchar(64)`, no collation); compared in SQL at `IdempotencyStore.cs:36`.
- **Evidence:** On a default SQL Server install (`SQL_Latin1_General_CP1_CI_AS`, to verify on the target DB), `abc` and `ABC` are the same key for the unique index and the lookup. **Ruling:** this is not a cross-user issue, because the scope is `(UserId, Key)` and `UserId` comes from the validated JWT. The worst case is that one user's two differently-cased keys collide, which gives a replay of their own response or a 422. That is low risk, since the client sends UUIDs.
- **Fix:** add `.UseCollation("Latin1_General_100_BIN2")` on `Key` and update the migration while it is still unapplied (Gate 1 decision 11). Alternatively, document that keys are case-insensitive.

### N2. Model-binding 400s, and 403/404, are stored and replayed for 24 h (open item 3)
- **Where:** `IdempotencyFilter.cs:137-162` (only exceptions, cancellation, 5xx and oversized responses are skipped).
- **Ruling: acceptable.** The hash covers method, path, query and the exact body bytes, so the same request deterministically produces the same 400. Replaying it leaks nothing, because it goes to the same user and is a response they already received. A replayed 403/404 reflects state at first execution. After a reassignment, the client must mint a new key for a new attempt, which the 1b outbox already does per operation.
- **Fix (docs only):** state this in README "Idempotency" ("a stored 4xx is final for that key; a new attempt needs a new key").

### N3. The 409 `current` from the race path is returned without re-checking ownership
- **Where:** `api/FieldTask.Api/Services/TaskService.cs:180-186`.
- **Evidence:** After `DbUpdateConcurrencyException`, the re-read task goes into the 409, even if it was reassigned to another technician in the meantime. In the pre-check path (`:153-163`), 409 correctly comes after 403. This is accepted today, because `GET /tasks/{id}` returns any task to any authenticated user (STRIDE row "**I**: 409 `current`": Accepted).
- **Fix:** none needed now. If read authorization is tightened later, re-apply the ownership check before including `current`.

### N4. Stored response bodies keep task data (including notes) after the task is deleted
- **Where:** `IdempotencyFilter.cs:150-162` stores the `TaskDetailDto`; `FieldTaskDbContext.cs` sets cascade only from `User`; `TaskService.DeleteTaskAsync` (`TaskService.cs:196`) does not touch `IdempotencyRecords`.
- **Evidence:** A deleted task's title and notes can stay in `IdempotencyRecords.ResponseBody` for up to 24 h, and they are replayable by the user who made the original request.
- **Fix:** document this in the data-retention notes. Optionally, lower `RetentionHours` once the 1b outbox retry window is known.

### N5. A replayed ProblemDetails keeps the original `correlationId` while the response header has a new one
- **Where:** `api/FieldTask.Api/Idempotency/StoredResponseResult.cs:16-30`.
- **Evidence:** A support ticket that quotes the body's id points at the first execution, not the replay request. The `IdempotencyKey` log property (`IdempotencyFilter.cs:51`) links the two, so this is a traceability inconvenience, not a gap.
- **Fix:** mention it in README "Logging", or log the original correlation id on replay.

### N6. To verify: `preserveStaticLogger: true` may silence `UseSerilogRequestLogging`
- **Where:** `api/FieldTask.Api/Program.cs:20-24`, `:108`.
- **Evidence (to verify):** Serilog's `RequestLoggingMiddleware` falls back to the static `Log` when `RequestLoggingOptions.Logger` is null. With `preserveStaticLogger: true`, the static `Log` stays the silent logger, so the one-line-per-request summary (status codes, which record 401/403/429 activity) could stop being written. Application `ILogger<T>` logs are unaffected. No test asserts the summary line.
- **Fix:** `app.UseSerilogRequestLogging(o => o.Logger = app.Services.GetRequiredService<Serilog.ILogger>());`, or add a `CapturingLogSink` test that asserts the "HTTP ... responded" line.

### N7. The demo-user link runs on every startup, in every environment, and matches technicians by name
- **Where:** `api/FieldTask.Api/Data/DbSeeder.cs:42`, `:73-95`. The demo users with fixed passwords (`:15-27`) were already there before this slice.
- **Evidence:** If the seeded technician is deleted (FK `SET NULL`), the next start links `bruno`/`chidi` to whichever technician is now named "Bruno Silva"/"Chidi Okafor". These are publicly known credentials, and the link now gives them write access through the status endpoint.
- **Fix:** run seeding and linking only in Development, or behind a `Seed:DemoData` flag. Link by a stable seeded id, not by display name.

---

## Verified OK (focus areas with no finding)

- **Replay IDOR:** the store's lookup and insert are scoped by `UserId` from `http.User.GetUserId()` (`IdempotencyFilter.cs:32`, `IdempotencyStore.cs:36`), which never comes from headers or the body. Tests `Status_SameKeyUsedByAnotherUser_...` and `Status_AnotherUserReusingMyKeyOnMyTask_...` cover cross-user reuse. Authorization filters run before the resource filter, so a replay never skips `[Authorize]` or policies.
- **Hash coverage:** the hash covers method, path and query, and raw body (`IdempotencyFilter.cs:185-198`). The user is covered by the key scope. The hash is compared in C# with ordinal comparison (`IdempotencyStore.cs:69`).
- **Header and log injection:** `Idempotency-Key` must be exactly one value, 1-64 characters of `[A-Za-z0-9-_.:]` (ASCII-only `IsAsciiLetterOrDigit`, `CorrelationIdMiddleware.cs:36-38`), validated before it is pushed to `LogContext` or stored. It is never echoed in a response header. The logged path is constrained by the `{id:int}` route.
- **Stored or replayed headers:** only status, content type, `Location` and body are stored. All come from our own response, never from request input, and cookies and auth headers are not stored. 5xx responses, which are the only ones that could carry exception text, are never stored. `Idempotency-Replayed` is the only added header, and it is exposed via CORS.
- **Status endpoint authorization:** check order 404 -> 403 -> 409 -> 422 (`TaskService.cs:141-170`). `RowVersion` is forced into the UPDATE, so a reassignment between the read and the write produces a concurrency failure, not a write. The actor comes only from the token (`UserClaims.ToTaskActor`). The DTO validates the enum and an 8-byte rowversion. No over-posting.
- **JWT:** issuer, audience, lifetime and signing key are validated (`Program.cs:81-90`). The key is read from config, not appsettings. `sub` and `technicianId` are emitted only by the server (`JwtTokenService.cs`). A stale `technicianId` claim for up to 8 h is an accepted risk (STRIDE row E).
- **Secrets:** none in `appsettings*.json` or the diff. The connection string uses Windows auth. The `Idempotency` section has no secrets.
- **Dependencies:** no vulnerable NuGet packages (direct or transitive). `npm audit` was not run, because 1a has no frontend changes.
- **AI/LLM:** `/tasks/suggest` is unchanged and correctly not `[Idempotent]`. Its rate limit and human-confirm gate are untouched.

---

## Re-review (loop 1), 2026-12-25

- Scope: the fixes for B1, S1, S2, S3, N1 and N6 (uncommitted working tree). The B1 rule comes from the human decision of 2026-12-25 (option B) at the end of `docs/requirements/offline-indexeddb.md`.
- Checks run: `dotnet build api/FieldTask.slnx` (succeeded, 0 warnings, 0 errors). `dotnet list ... --vulnerable --include-transitive` found no vulnerable packages. A grep of `api/FieldTask.Api/*.json` for secrets found nothing. Tests were not run, and Kestrel-only behaviour was not exercised, because the app was not run.
- Migration reference corrected: the idempotency migration is now `20261225164433_AddIdempotencyRecords` (regenerated, not applied anywhere). The old `20261225085456_*` files are gone. The model snapshot and the Designer both contain `ClaimToken` and the BIN2 collation.

### Status per finding

| Id | Severity | Status | Notes |
|---|---|---|---|
| B1 | Blocker | **Closed** | See below |
| S1 | Should-fix | **Closed** | Residual covered by new N8 |
| S2 | Should-fix | **Closed** | |
| S3 | Should-fix | **Closed** (fencing), residual downgraded to Nit | Lease length is unchanged, see S3 below |
| N1 | Nit | **Closed** | |
| N2-N5, N7 | Nit | Open (unchanged, accepted or docs-only) | Not in scope of this loop |
| N6 | Nit | **Closed** | |
| N8 | Nit | **New** | 500 instead of 413 for oversized chunked body (to verify under Kestrel) |
| N9 | Nit | **New** | Assign returns 500 for a pre-upgrade token without `sub` |

New count: Blocker 0, Should-fix 0, Nit 8 (N2, N3, N4, N5, N7 still open; S3 residual; N8 and N9 new). **Release blocked: no.**

### B1: Closed
- `TaskService.cs:106-111` and `:152-153`: a non-Manager passes only if `actor.TechnicianId` is set, `task.TechnicianId is null` on the **server-loaded** row, and `dto.TechnicianId == own`. Everything else returns `AssignOutcome.Forbidden`, which `TasksController.cs:71-75` maps to a 403 `ProblemDetails` with a fixed message. The actor comes only from the token (`UserClaims.ToTaskActor`). This matches decision option B exactly, including "no linked technician -> 403".
- **Race between the check and the write:** none exploitable. The check uses the tracked entity loaded at `:94-97`. The write forces `TechnicianId` and `Status` as modified (`:126-127`) and sets `RowVersion.OriginalValue = dto.RowVersion` (`:132`), so the UPDATE carries `WHERE RowVersion = @client`. If another assignment lands between the read and the write, the rowversion has changed, so the UPDATE affects 0 rows and returns a 409 (`:138-146`). If the client sends a rowversion that differs from the loaded row, the write can never succeed, because rowversions are never reused. Two technicians racing for the same unassigned task: one wins and the other gets a 409.
- **Check order:** 404 -> 403 -> technician-exists -> rowversion, so a forbidden caller cannot probe technician ids or rowversions. `AssignAuthorizationTests.cs` covers the order (`:142`, `:153`, `:167`) and every option-B case at service level and endpoint level (`:65-140`, `:201-261`).
- The bypass chain from the original finding (assign to self, then change status) is now refused at step 1 for any task that already has a technician.
- Residual (accepted by the decision): a technician can claim any **unassigned** task, including an unassigned `Done` task (for example after its technician was deleted, FK `SET NULL`), which assign resets to `Assigned` (`TaskService.cs:118`). This is within the agreed rule. It is noted here for the design/STRIDE row, not as a finding.

### S1: Closed
- `TasksController.cs:97` adds `[RequestSizeLimit(16 KB)]`. `IdempotencyFilter.cs:198-221` rejects `Content-Length > MaxRequestBytes` up front and counts bytes in the read loop (it does not trust `Content-Length`). It returns `null`, which becomes a 413 at `:54-62` **before** `TryBeginAsync`, so no record is created. Tests: `StatusEndpointLimitsTests.cs:56` (Content-Length path) and `:88` (chunked path, against the filter cap).
- **Does the 413 leak anything?** No. The body is a `ProblemDetails` built by `ProblemDetailsFactory` (with correlationId). Its detail echoes only the configured byte limit, which is not sensitive. The log line (`:57-58`) records the limit and `Path` only (`Path` is constrained by the `{id:int}` route), not body content. No stack trace, no request echo.
- Residual: see N8.

### S2: Closed
- `RateLimitingExtensions.cs:59-60` adds the `status` policy: a per-user token bucket (burst 30, 60/min, `QueueLimit 0`), applied at `TasksController.cs:98`. The 429 goes through `IProblemDetailsService` with `Retry-After` (`:26-51`).
- **Partition key:** `User.Identity.Name` (`:77`), which is the `ClaimTypes.Name` = `Username` claim the server issues (`JwtTokenService.cs:20`). Usernames are server-assigned and signed into the token, so a caller cannot pick another user's bucket.
- **Anonymous callers:** `UseRateLimiter` sits after `UseAuthentication`/`UseAuthorization` (`Program.cs:114-116`), and the controller is `[Authorize]`. An anonymous or invalid-token request is rejected with 401 by the authorization middleware before the limiter runs, so it never reaches the `"anonymous"` fallback bucket and cannot drain a shared bucket. The fallback stays unreachable for this endpoint. If the policy is ever applied to an `[AllowAnonymous]` endpoint, every anonymous caller would share one bucket (one caller could exhaust it for all). Keep the policy on authorized endpoints only.
- Because the limiter is middleware, a 429 never reaches the idempotency filter, and the test asserts no record is created (`StatusEndpointLimitsTests.cs:128-157`). Growth is now bounded to about 86k rows per user per day at the defaults. The optional per-user active-record cap was not added, which is acceptable.

### S3: Closed (fencing); residual is a Nit
- `IdempotencyStore.cs:63-66` (new token on insert) and `:84-93` (new token on takeover). `CompleteAsync`/`AbandonAsync` now filter on `Id AND ClaimToken AND StatusCode IS NULL` (`:100-114`). The filter carries the token through (`IdempotencyFilter.cs:90`, `:154`, `:164-166`). A late `Abandon` or `Complete` from a request that lost its lease is now a no-op. Tests are at `IdempotencyStoreTests.cs:209-252`.
- **Residual (Nit, not new):** `LeaseSeconds` is still 30 (`IdempotencyOptions.cs:321`, `appsettings.json:25`), the same as SqlClient's default command timeout. Fencing stops the stale owner from corrupting the record, but a slow-but-alive original and the takeover can still **both execute the action**. For the status endpoint, `RowVersion` turns the second write into a 409, as before. Before `[Idempotent]` is put on an endpoint without optimistic concurrency (`POST /tasks`), raise the lease well above the longest request, or set a command/request timeout below it.

### N1: Closed
`FieldTaskDbContext.cs:60` sets `.UseCollation("Latin1_General_100_BIN2")`. It is present in `20261225164433_AddIdempotencyRecords.cs:21`, the Designer (`:50`) and the snapshot (`:47`). The unique index `(UserId, Key)` therefore compares keys case-sensitively. `IdempotencyStoreTests.cs:263` covers differently-cased keys.

### N6: Closed
`Program.cs:109-110` sets `o.Logger` to the host's `Serilog.ILogger`, so the request summary no longer falls back to the silent static logger. `RequestLoggingTests.cs` exists for it.

### N8 (New, Nit): an oversized body without Content-Length may give a 500, not a 413 (to verify under Kestrel)
- **Where:** `TasksController.cs:97` (`[RequestSizeLimit]` = 16384), `IdempotencyFilter.cs:211` (read loop with the same 16384 cap), `ExceptionHandlingMiddleware.cs:17`, `:53-57`.
- **Evidence (to verify):** With Kestrel, `[RequestSizeLimit]` sets `MaxRequestBodySize`. For a chunked body, Kestrel throws `BadHttpRequestException` (413) from `Body.ReadAsync` once the limit is passed. That happens **before** the filter's own `total > maxBytes` check can return its 413, because both limits are 16384. The exception reaches `ExceptionHandlingMiddleware`, whose `Classify` has no case for it, so it becomes a generic 500 logged at Error. Nothing leaks: the detail is generic and no claim was made (the throw happens before `TryBeginAsync`). The status code is wrong, though. The 1b sync engine treats 5xx as transient and retries forever (requirements Q6), and the Error-level noise can hide real errors. The same happens if `Idempotency:MaxRequestBytes` is configured above 16 KB (allowed up to 1 MB by `IdempotencyOptions.cs:329`), because Kestrel then always cuts first. TestServer does not enforce `[RequestSizeLimit]` (`StatusEndpointLimitsTests.cs:47`), so no test covers this path.
- **Fix:** map `Microsoft.AspNetCore.Http.BadHttpRequestException` to its own `StatusCode` (413/400) at Warning level in `ExceptionHandlingMiddleware.Classify`, or catch it in `HashRequestAsync` and return `null`. Optionally, validate that `MaxRequestBytes` <= the attribute value.

### N9 (New, Nit): `PUT /tasks/{id}/assign` returns 500 for a token issued before the `sub` claim existed
- **Where:** `TasksController.cs:61` calls `User.ToTaskActor()`, which throws `InvalidOperationException` when there is no user id (`UserClaims.cs:24-28`). Assign is not `[Idempotent]`, so nothing answers the 401 first, unlike the status endpoint (`IdempotencyFilter.cs:32-38`).
- **Evidence:** For up to 8 h after deployment (token lifetime), a user holding a pre-upgrade token gets a generic 500 (Error log) on assign instead of "please log in again". This is fail-closed (no write happens) and nothing leaks, but it is the wrong status, and it is a new call site that this fix introduced. `ChangeStatusEndpointTests.cs:177` covers the legacy-token case for status only.
- **Fix:** in `AssignTask`, return a 401 `ProblemDetails` when `User.GetUserId()` is null (or add a small shared helper or filter for actor-based actions), and add an endpoint test with a pre-upgrade token.

### Verdict
All Blocker and Should-fix findings are closed. No new Critical, High or Medium findings. **Release blocked: no** (subject to the test phase actually running the suite against SQL Server). N8 and N9 are recommended before 1b, because the sync engine's retry behaviour depends on correct 4xx/5xx classification.
