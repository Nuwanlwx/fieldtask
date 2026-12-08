---
name: dotnet-api-conventions
description: How to write backend code in FieldTask's ASP.NET Core API - controllers, services, DTOs, ProblemDetails, EF Core entities and migrations, DI, IClock, rate limiting. Use whenever adding or changing code under api/FieldTask.Api.
---

# .NET API Conventions (FieldTask)

## Adding an endpoint
1. DTO records in `Dtos/<Area>Dtos.cs` (request + response); validation attributes on request DTOs.
2. Service method on the interface in `Services/I<Area>Service.cs` and the implementation; take a `CancellationToken ct`.
   Multi-outcome operations return a result with an outcome enum, like `AssignOutcome`.
3. Controller action: primary-constructor DI, route under `api/v1/...`, `[ProducesResponseType]` for each error status,
   map outcomes with `switch` -> `Ok`/`CreatedAtAction`/`Problem(statusCode, title, detail)`. Unknown outcome ->
   `InvalidOperationException`.
4. Class-level `[Authorize]` stays; add `[Authorize(Policy = "ManagerOnly")]` for manager actions;
   `[EnableRateLimiting(...)]` for expensive endpoints (see `RateLimiting/`).
5. Register new services in `Program.cs` (scoped by default, singleton only for stateless things like `IClock`).
6. Add a request to `FieldTask.Api.http` for manual testing.

## Data changes
- Entity in `Domain/Entities`, configuration in `FieldTaskDbContext.OnModelCreating`.
- `dotnet ef migrations add <PascalCaseName> --project api/FieldTask.Api`, then review the generated migration
  (no accidental drops; defaults for new non-null columns).
- Reads: `AsNoTracking()` and projection to DTOs. Writes: handle `DbUpdateConcurrencyException` -> 409 outcome.
- Seed data only in `DbSeeder` and idempotent.

## Cross-cutting
- Time: `IClock.UtcNow`. Logging: `ILogger<T>` with message templates (`"Task {TaskId} assigned"`), no string interpolation.
- External APIs: typed or named `HttpClient` via `IHttpClientFactory`, timeout set, transient-only retries (see `AiSuggestionService.SendWithRetryAsync`).
- Config: options from `IConfiguration`; secrets from user-secrets locally (`dotnet user-secrets set ... --project api/FieldTask.Api`) and env vars in containers.
- Comments explain *why* (the codebase does this well; keep it up).

## Done means
`dotnet build api/FieldTask.slnx` has no new warnings, and the tests for the change are written and passing.
