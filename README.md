# FieldTask 
 
A mini field-service task manager demonstrating ASP.NET Core Web API (EF Core, SQL) + Angular 17 (NgRx) architecture. 
 
Architecture decisions are documented per section below. 

## Middleware order

The request pipeline is built in this order, and the order is deliberate. A request flows down the list; the response flows back up.

1. **Correlation ID**: reads `X-Correlation-Id` from the request (or creates a GUID), pushes it into Serilog's `LogContext`, and echoes it on the response. The incoming value is validated (max 64 characters, letters/digits/`-_.:` only) so a client cannot inject odd characters into the logs. It is outermost because it is trivial and cannot fail, and every log line below it, including the exception log, then carries the ID.
2. **Serilog request logging**: writes one summary line per request. It sits outside the exception handler so it sees the final status code, and so the same exception is not logged twice.
3. **Exception handler**: catches anything thrown further down the pipeline and returns a generic 500 `ProblemDetails`. The stack trace goes to the log only, never to the client; the response carries the `correlationId` so support can find the log entry.
4. **HTTPS redirection**
5. **CORS**: only the origins listed in `Cors:AllowedOrigins` (the Angular dev server) may call the API from a browser. It runs before authentication and endpoints, and its headers are already on the response if a later step fails.
6. **Authentication / authorization**: JWT bearer auth (`AddJwtBearer`). `POST /api/v1/auth/login` verifies a username/password against the seeded `Users` table and issues a signed token (`Jwt:SigningKey`, read from configuration at the moment the token handler needs it, not eagerly, so test overrides are respected). Every `TasksController` endpoint requires `[Authorize]`; `DELETE /tasks/{id}` additionally requires the `ManagerOnly` policy (`RequireRole("Manager")`). `PUT /tasks/{id}/assign` is resource-level (in `TaskService`, see "Assign rule" below). The `technicianId` claim is fixed when the token is issued and stays valid for the token lifetime (8 h): relinking or deleting a user's technician takes effect only at the next login (ownership of a task is still checked against the database on every call). It runs after CORS so a rejected preflight never reaches it, and before endpoints so no handler runs for an unauthenticated/unauthorized request.
7. **Rate limiter** (`UseRateLimiter`): after authentication so the per-user partition key (the user name) is known, and so unauthenticated 401s never spend anyone's budget. Only endpoints with `[EnableRateLimiting]` are affected (today `POST /tasks/suggest` and `PUT /tasks/{id}/status`); a rejected request gets 429 + `Retry-After`. Limits are per user and configurable (`RateLimiting:Suggest`, `RateLimiting:Status`; the status default is a burst of 30, refilled by 60 per minute).
8. **Endpoints** (`MapControllers`): MVC filters run inside this step, in this order: authorization filters, then the **`[Idempotent]` resource filter** (see "Idempotency" below), then model binding and the `[ApiController]` 400, then the action. The filter is deliberately *not* a pipeline step, so the order above is unchanged.

Every `ProblemDetails` body the API returns (400, 404, 409, 500) includes the same `correlationId`, so an error a user reports can be traced to its log lines.

## Status endpoint

`PUT /api/v1/tasks/{id}/status` with body `{ "status": "Done", "rowVersion": "<base64>" }` and a mandatory `Idempotency-Key` header. It exists so a technician (possibly offline, replaying a queue later) can change a task's status without a lost update.

- **Rules** (`Domain/TaskStatusTransitions.cs`, the server is the authority): a Technician may move only their own task between `Assigned` and `Done`; a Manager may move any task to any status (except `Assigned` on a task with no technician). Ownership is checked in `TaskService` on the server's current state, not in the controller.
- **Check order**: 404 (no such task) -> 403 (not yours) -> 409 (stale `rowVersion`) -> 422 (transition not allowed). A no-op change (same status) still goes through the `rowVersion` check.
- **Abuse limits**: body capped at 16 KB (413) and a per-user token bucket (`RateLimiting:Status`, 429 + `Retry-After`); both are applied before a record is created.
- **Responses**: 200 `TaskDetailDto` (with the new `rowVersion`); 400 invalid body or missing/invalid `Idempotency-Key`; 401; 403; 404; 413; 409 with the server's current task in `extensions.current` (same shape as assign, `ConflictResults`); 422 (also: key reused with another request); 429 + `Retry-After` (user over the rate limit; `Retry-After: 1` when the same key is still being processed).
- Every `ProblemDetails` carries `correlationId`; the success log line is `Task {TaskId} status {From} -> {To} by user {UserId}`.

## Assign rule

`PUT /api/v1/tasks/{id}/assign` (decision recorded in `docs/requirements/offline-indexeddb.md`, option B). Without it, a technician could assign any task to themselves and then pass the status endpoint's ownership check.

- **Manager**: may assign any task to any technician.
- **Technician**: only when the task currently has **no technician** and `technicianId` is **their own** (from the token). Anything else (another technician, a task that already has one, a user with no linked technician) is **403**.
- **Check order**: 404 (no such task) -> 403 -> 400 (technician not found) -> 409 (stale `rowVersion`). The outcome is `AssignOutcome.Forbidden`; the actor comes from the token (`TaskActor`), as in the status endpoint.

## Idempotency

A retried write (network timeout, offline queue resend) must not be applied twice. Actions marked `[Idempotent]` (today only the status endpoint; `/tasks/suggest` is deliberately not) require an `Idempotency-Key` header (1-64 characters of `A-Za-z0-9-_.:`, the same rule as the correlation id).

**Where it runs.** `IdempotentAttribute` is an `IFilterFactory` that creates the scoped `IdempotencyFilter`, an MVC *resource filter*: after authorization filters, before model binding. So 401, policy 403 and rate-limit 429 never reach it and never create a record, a replay never touches the service, and an exception thrown inside still goes to `ExceptionHandlingMiddleware`. It is opt-in per action; a new idempotent endpoint only adds the attribute.

**Algorithm** ("claim first, then execute"; persistence is `IIdempotencyStore`, the filter only speaks HTTP):
1. No user id in the token -> 401 "Please log in again". Missing/invalid key -> 400.
2. Hash `METHOD \n path+query \n raw body` (SHA-256 hex). The same key on another task or body therefore has another hash.
3. `TryBeginAsync(userId, key, hash)` inserts a record with `StatusCode = NULL` (in progress). The **unique index on `(UserId, Key)`** decides which of several concurrent identical requests wins; this is what guarantees "exactly one executes".
   - finished with the same hash -> **replay**: the stored status, content type, `Location` and body are sent again with `Idempotency-Replayed: true`; the action does not run;
   - same key, different hash -> **422**;
   - still in progress -> **429 + `Retry-After: 1`**. (The IETF draft suggests 409, but our client already treats 409 as "conflict, ask the user"; 429 makes it wait, resend and get the replay.)
   - in progress but the lease (`LockedUntil`, 30 s) has run out (the server died mid-request) -> the request takes the record over and executes.
   - **Claim fencing**: every claim and every takeover stores a fresh `ClaimToken` (Guid) and hands it to its owner. `CompleteAsync` and `AbandonAsync` match it in their `WHERE`, so a request that was only slow can never delete or overwrite the takeover's claim.
4. The winner runs with `Response.Body` wrapped in a copy stream. 2xx and 4xx responses are stored (`CompleteAsync`) - a 409/422 is a legitimate answer and is replayed; an unhandled exception, cancellation, a 5xx or a response over `MaxStoredResponseBytes` drops the claim (`AbandonAsync`) so a retry executes again. Both use `CancellationToken.None`, because the request token may already be cancelled.
5. **Limits**: the filter reads at most `Idempotency:MaxRequestBytes` (16 KB) of body (`Content-Length` first, then the read loop counts; over it -> **413** before any record is created); the status action also has `[RequestSizeLimit]`, which makes Kestrel stop earlier. `Key` uses a binary collation (`Latin1_General_100_BIN2`), so keys are **case-sensitive**.
6. Scope: records belong to the user from the validated JWT, never from the request, so one user can never receive another user's response. Records live 24 hours (`ExpiresAt`); an expired record is treated as absent when it is read (lazy expiry), and `IdempotencyCleanupService` (hosted, hourly, `PurgeExpiredAsync` in batches of 1 000, uses `IClock`) bounds the table size.

**Known window.** The business write and `CompleteAsync` are two transactions (we never hold a transaction across the action, which may call Gemini in later slices). If the process dies between them, the lease expires and a retry executes again; for the status endpoint the `rowVersion` is then stale, so the answer is a 409, never a double apply.

**Logging.** The filter pushes `IdempotencyKey` into Serilog's `LogContext` for the whole request, so every attempt of one operation (first try, retries after a 5xx, the replay) can be found with one search, next to `CorrelationId`.

**Config** (`appsettings.json`, section `Idempotency`, no secrets): `RetentionHours` 24, `LeaseSeconds` 30, `MaxStoredResponseBytes` 65536, `MaxRequestBytes` 16384, `CleanupIntervalMinutes` 60. CORS exposes `Idempotency-Replayed` so the SPA can read it.

## Logging

Serilog writes to two sinks, configured in `appsettings.json`:

- **Console**: what you see in the terminal while developing.
- **File**: `Logs/fieldtask-<date>.log`, one file per day (`rollingInterval: Day`), so history survives closing the terminal or restarting the app. `Logs/` is gitignored; it's runtime output, not source.

Every line carries the request's `{CorrelationId}`, so debugging a reported issue is: get the ID from the error response (or, once the frontend surfaces it, from the user), then search the log file for it, e.g. `Select-String "7a3f..." Logs\fieldtask-20260922.log`. That single search returns the full timeline for that one request, including any warnings logged from inside the service layer and the full stack trace if it threw.

**What I'd add for production**: this app is a single instance writing local files, fine for a demo but not for anything running on more than one machine. A real deployment would keep the Console sink as-is, since containerized apps are expected to write structured logs to stdout, and let the hosting platform (Docker/Kubernetes/App Service) collect it. The File sink would be replaced or supplemented by a centralized log aggregator, e.g. Serilog.Sinks.Seq, or Application Insights, so a correlation ID can be searched across every instance and every service at once, rather than one server's disk. Production would also add alerting on `ERR`-level volume (Sentry, Application Insights, or platform-native alerts) instead of relying on someone watching logs.

## AI task suggestion

`POST /api/v1/tasks/suggest` turns a free-text complaint into a structured task draft, using Google's Gemini API (`IAiSuggestionService` / `AiSuggestionService`). It's deliberately the first of a staged set of AI-agent features built on this same app — see `Services/AiSuggestionService.cs` for the implementation.

**How it works**: the complaint text is sent to Gemini with a single function declaration (`draft_task`) and `tool_config.function_calling_config.mode = "ANY"` pinned to that function — this forces a structured `{ title, priority, summary }` response instead of letting the model reply in free text. The endpoint sits behind the same `[Authorize]` as the rest of `TasksController`, so it isn't publicly callable.

**Human-confirm gate**: the endpoint only returns a *draft* — it never creates a task itself. The Angular `SuggestTaskPage` shows the draft in an editable form; a real task is only created when the user explicitly clicks "Confirm & Create Task", which calls the existing `POST /tasks` with whatever the form holds at that point (the AI's draft, possibly hand-edited). This is a deliberate design choice, not a missing feature — an AI agent that can write to the database unsupervised is a different (and much riskier) thing to build and review.

**Duplicate detection (RAG)**: before drafting, `POST /tasks/suggest` also searches existing `ServiceTasks` for likely duplicates, so a user doesn't end up creating a second task for something already reported. Every task's title is embedded into a vector when the task is created (`IEmbeddingService`, Gemini's `embedContent` endpoint) and stored as `ServiceTask.EmbeddingJson`. `ITaskSearchService.FindSimilarTasksAsync` embeds the new complaint text the same way, then scores it against every stored task by cosine similarity — `O(n·d)` where `n` is the number of stored tasks and `d` is the embedding dimension, done in memory since SQL Server has no native vector search, fine at this scale but the first thing to revisit if the task table grew large. Matches above an 0.80 similarity threshold come back to the frontend, which shows them in a warning box linking to the existing task. The draft call and the duplicate search run concurrently via `Task.WhenAll`, since neither depends on the other's result — no reason to pay their latency twice.

**Why Gemini's free tier**: this is a learning/demo project, not a revenue-generating product, so a paid API wasn't worth the ongoing cost. The tradeoff is real and worth stating plainly: the free tier is noticeably less reliable under load than a paid tier — see the gaps below.

**Retry with backoff**: Gemini's free-tier model does occasionally return a 503 ("high demand") or fail to respond before the `HttpClient` timeout — found by hitting this for real while testing Phase 2, not theorized in advance. `AiSuggestionService.SendWithRetryAsync` retries the draft call up to three times with exponential backoff (2s, 4s) when the failure is transient (429/503/504, or a client-side timeout), and fails fast on anything else — a 404 from a deprecated model name, for instance, which retrying would never fix.

**Gaps, found by actually using it, not theorized in advance:**
- **No output schema validation.** The response is parsed assuming Gemini's `functionCall.args` always has `title`/`priority`/`summary` in the expected shape; a malformed or missing field currently throws rather than failing gracefully with a clear error.
- **No rate limiting on the endpoint**, which matters more here than on the rest of the API since each call costs real (if currently free-tier) usage against an external quota.
- **No evaluation set.** There's no automated check that the model's suggestions stay reasonable over time (e.g. if the prompt is edited later) — only manual spot-checking so far.
- **No backfill for pre-existing tasks.** Tasks created before the embedding feature shipped have `EmbeddingJson = NULL` and are silently excluded from duplicate search until someone re-saves them or a backfill script runs.

These are intentionally left as named next steps, not silently ignored.

## Running the API in Docker locally

The `Dockerfile` (built for Azure Container Apps) also works for local development, independent of whatever's set up natively on the host machine. A Linux container can't use Windows Trusted Connection to reach a local SQL Server instance, so this path needs SQL Server authentication instead of the Windows integrated auth used for native local dev:

1. Enable **SQL Server and Windows Authentication mode** (SSMS → right-click the server → Properties → Security) and the **TCP/IP** protocol (SQL Server Configuration Manager), then restart the SQL Server service — both changes require a restart to take effect.
2. Create a login scoped to just this database, rather than reusing `sa` or a personal account:
   ```sql
   CREATE LOGIN fieldtask_docker WITH PASSWORD = '...';
   USE FieldTask;
   CREATE USER fieldtask_docker FOR LOGIN fieldtask_docker;
   ALTER ROLE db_owner ADD MEMBER fieldtask_docker;
   ```
3. Build and run, passing secrets as environment variables rather than baking them into the image:
   ```powershell
   docker build -t fieldtask-api -f api/FieldTask.Api/Dockerfile api/FieldTask.Api
   docker run --rm -p 5233:8080 `
     -e ConnectionStrings__Default="Server=host.docker.internal;Database=FieldTask;User Id=fieldtask_docker;Password=...;TrustServerCertificate=True" `
     -e Gemini__ApiKey="..." `
     -e Jwt__SigningKey="..." `
     fieldtask-api
   ```
   `host.docker.internal` is Docker Desktop's DNS name for the host machine, as seen from inside the container. `TrustServerCertificate=True` is a local-dev-only shortcut around SQL Server's self-signed certificate — never appropriate against a real production server.

This runs with `ASPNETCORE_ENVIRONMENT=Production` by default, same as the deployed container, so `/scalar/v1` isn't mapped; pass `-e ASPNETCORE_ENVIRONMENT=Development` as well if you want the interactive API docs.

## Production gaps (what this demo deliberately skips)

This is a focused exercise to keep full-stack patterns sharp, not production software. Some choices below are simplifications appropriate for a small demo; others are things a real deployment would need on top.

**Database**
- Now on SQL Server (Developer Edition) instead of SQLite, with a real `rowversion` column backing optimistic concurrency — but it's still one local instance with no high availability. Production would run it as a managed service (Azure SQL, or SQL Server with an Always On availability group) and add connection resiliency (`EnableRetryOnFailure`) for transient network failures.
- The connection string uses Windows (integrated) authentication with no password, so it's harmless in `appsettings.json` for now. A real deployment authenticating with SQL credentials would need that connection string moved to User Secrets locally and a secret manager (Azure Key Vault, AWS Secrets Manager) once deployed — never in source control.

**Auth & security**
- JWT bearer auth is implemented (see Middleware order above). The signing key lives in User Secrets locally and a Container Apps secret in the deployed environment — never in `appsettings.json`.
- No refresh tokens — a token is valid until it expires, with no way to revoke it early (e.g. if a user's role changes or an account is disabled). A real deployment would add short-lived access tokens plus a refresh-token flow, or a server-side denylist.
- No rate limiting — nothing currently stops a client from hammering an endpoint, and this matters more now that `/api/v1/tasks/suggest` calls a billed-by-usage external AI API (see below). ASP.NET Core's built-in `AddRateLimiter` middleware would be the next step.
- CORS protects browser clients only; it is not authentication, and server-to-server callers would need their own auth story.

**Observability**
- Logs currently go to console and a local rolling file. A deployed system would ship the same structured logs to a centralized sink (Seq, Application Insights, ELK) so a correlation ID can be searched across every instance at once, not one server's disk.
- No `/health` endpoint for readiness/liveness probes (trivial to add with `AddHealthChecks()`), no metrics/dashboards, no distributed tracing (OpenTelemetry) across service calls.

**Reliability & delivery**
- xUnit tests exist (`FieldTask.Tests` — `TaskServiceTests`, `AuthEndpointTests`, a real `WebApplicationFactory` integration test against SQL Server), but there's no CI pipeline running them automatically — nothing currently blocks a regression from being committed and pushed.
- Idempotency exists only where `[Idempotent]` is applied (the status endpoint, see "Idempotency"). `POST /api/v1/tasks` is not covered yet, so a retried create (e.g. after a network blip) would still create a duplicate task.
- No graceful shutdown handling for in-flight requests during a deploy.

**Deliberate simplifications** (not gaps so much as scope decisions, worth being able to explain)
- No repository/unit-of-work layer on top of EF Core — `DbContext` already fills both roles, and an extra layer would be unjustified indirection at this scale.
- No AutoMapper — DTO mapping is a few explicit lines per type, which stays easy to read and debug at this size; a much larger DTO surface might justify a mapping library.
- No caching layer (e.g. Redis) — reads are cheap enough at this scale that a cache would add complexity without a measurable benefit yet.
