# FieldTask — guide for Claude

A field-service task manager: ASP.NET Core Web API + Angular SPA, with an AI "suggest task" feature (Gemini).
`README.md` is the architecture record: read the relevant section before changing middleware, logging, auth or the AI feature.

## Layout
- `api/FieldTask.Api/` — .NET 10 Web API (controllers -> services -> EF Core `FieldTaskDbContext`, SQL Server)
  - `Controllers/` thin; `Services/` business logic behind interfaces (`ITaskService`, `IAiSuggestionService`, ...)
  - `Dtos/` request/response records; `Domain/Entities`, `Domain/Enums`; `Migrations/` EF Core
  - `Middleware/` correlation id + exception handling; `RateLimiting/` per-user token bucket
- `api/FieldTask.Tests/` — xUnit; `TestSupport/` holds fakes, `SqlServerTestDatabase`, `AuthApiFactory`
- `web/fieldtask-web/` — Angular 22, standalone components, NgRx store/effects, Vitest, Prettier
- `infra/main.bicep` — Azure resources (ACR, Container Apps). `infra/*.json` is generated, gitignored
- `.github/workflows/ci-cd.yml` — test -> build & push images to ACR -> deploy to Azure Container Apps

## Commands
```powershell
# API
dotnet build api/FieldTask.slnx
dotnet test api/FieldTask.Tests/FieldTask.Tests.csproj      # needs SQL Server, see below
dotnet run --project api/FieldTask.Api                      # docs at /scalar/v1 in Development
dotnet ef migrations add <Name> --project api/FieldTask.Api

# Web (run inside web/fieldtask-web)
npm ci
npm test -- --watch=false
npm run build
npx prettier --check "src/**/*.{ts,html,scss}"
```
API tests create and drop a throwaway SQL Server database per test. Locally they use Windows auth against `Server=.`;
set `TEST_DB_CONNECTION` to point elsewhere (CI uses a SQL Server service container). If SQL Server isn't reachable,
say so; never report tests as passing without running them.

## Backend conventions
- Controllers stay thin: call a service, map outcomes to HTTP. Errors use `Problem(...)` -> `ProblemDetails`
  (every body carries `correlationId` automatically). Never return stack traces or exception messages to clients.
- Service results with several outcomes use an outcome enum (see `AssignOutcome`), not exceptions for control flow.
- Time comes from `IClock` (tests use `FakeClock`), never `DateTime.Now/UtcNow` directly.
- External HTTP (Gemini) goes through `IHttpClientFactory` and an interface so tests can fake it (`StubHttpMessageHandler`).
- All endpoints `[Authorize]` by default; role-restricted actions use a named policy (`ManagerOnly`).
- Model change => new EF migration in the same change. Optimistic concurrency uses `RowVersion` (409 on conflict).
- Middleware order in `Program.cs` is deliberate and documented in README — don't reorder without updating it.
- Secrets (`Jwt:SigningKey`, `Gemini:ApiKey`, connection strings with passwords) live in user-secrets / env vars,
  never in `appsettings*.json`.

## Frontend conventions
- Standalone components with `inject()`; read store state via `store.selectSignal(feature.selectX)`.
- Feature folders under `src/app/features/<feature>/` with `state/` (actions, reducer via `createFeature`, effects).
- HTTP only in `core/*-api.service.ts`; effects call them and map to `...ApiActions` success/failure.
- Prettier: printWidth 100, single quotes.

## AI feature rules
- `/tasks/suggest` returns a draft only; a human confirms before anything is written. Keep that gate.
- Treat model input and output as untrusted: validate with `TaskDraftValidator`, keep the prompt-injection guard
  and rate limit. Tests must use fakes; never call the real Gemini API from tests.

## How we work (SDLC agents)
The main agent is `orchestrator` (`.claude/agents/orchestrator.md`); specialists live in `.claude/agents/`,
procedures in `.claude/skills/`. Phases: Requirements -> Design -> Implement -> Test -> Security & Code review -> Release.
Human approval gates: after Design, and before any commit, push, migration against a real DB, or deploy.
**Pushing to `master` triggers CI/CD and can deploy to Azure — treat a push as a release.**

## Docs
- `docs/requirements/` user stories + acceptance criteria
- `docs/design/` technical designs; significant decisions also get a README section or `docs/adr/`
- `docs/test-reports/`, `docs/security/` review outputs; `docs/STATUS.md` progress (kept by orchestrator)
