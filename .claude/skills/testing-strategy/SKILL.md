---
name: testing-strategy
description: Plan, write and run FieldTask tests - xUnit (services, WebApplicationFactory endpoint tests on throwaway SQL Server DBs) and Vitest (Angular components, NgRx reducers/effects). Use after implementation, for bug fixes, or when reviewing test coverage.
---

# Testing Strategy (FieldTask)

## Backend (api/FieldTask.Tests, xUnit)
- **Service tests**: `using var testDb = new SqlServerTestDatabase();` seed via `testDb.CreateContext()`, then build the
  service with `FakeClock`, `NullLogger<T>.Instance` and fakes (`FakeEmbeddingService`, `FakeAiSuggestionService`, ...).
  See `TaskServiceTests.cs`.
- **Endpoint tests**: `AuthApiFactory` boots the real pipeline (auth, middleware, rate limit) with seeded users;
  see `AuthEndpointTests.cs` and `RateLimitTests.cs`. Assert status codes, `ProblemDetails` shape and `correlationId`.
- **HTTP to Gemini**: `StubHttpMessageHandler`. Never hit the real API.
- Name tests `Method_Condition_Expected`. Use real SQL Server (not SQLite/InMemory): concurrency relies on `rowversion`.
- Run: `dotnet test api/FieldTask.Tests/FieldTask.Tests.csproj` (needs SQL Server; `TEST_DB_CONNECTION` overrides).

## Frontend (web/fieldtask-web, Vitest via `ng test`)
- Reducers: pure function tests, one per action.
- Effects: provide mock actions and a mock `TaskApiService`; assert success and failure actions.
- Components: `TestBed` with `provideMockStore`; test rendering of loading, error and empty states and the dispatched actions.
- Run: `npm test -- --watch=false` inside `web/fieldtask-web`.

## Process
1. Map every acceptance criterion in `docs/requirements/<feature>.md` to at least one test.
2. Cover the happy path, validation (400), auth (401/403), not found (404), conflict (409), rate limit (429) where relevant.
3. Bug fix: write a failing test that reproduces it first.
4. Run the suites and report real output. Never weaken or delete a failing test; report it.

## Output
Tests next to existing ones, plus `docs/test-reports/<feature-slug>.md`:

| Acceptance criterion | Test(s) | Status |
|---|---|---|

Note: CI currently runs only the API tests. If a change adds web tests, mention that they don't run in CI yet.
