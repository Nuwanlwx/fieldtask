---
name: engineering-fundamentals
description: Core software engineering fundamentals applied to FieldTask - OOP, SOLID, DSA and Big-O, ACID transactions and concurrency, clean code, error handling and testability. Use when designing, writing or reviewing any code, and name the principle when you flag a problem.
---

# Engineering Fundamentals (FieldTask)

Apply these with judgement: the goal is simple, correct, changeable code, not maximum abstraction.
When you flag or justify something, **name the principle** (for example "SRP", "O(n^2)", "lost update") so a human learns from it.

## OOP
- **Encapsulation**: an object protects its own rules. Prefer methods that keep an entity valid (`task.AssignTo(tech, now)`)
  over many callers setting properties. Do not expose mutable collections when callers should not change them.
- **Abstraction**: depend on what something does, not how. `IClock`, `IEmbeddingService`, `ITaskService` are the model.
- **Inheritance**: rarely. Prefer composition (inject a collaborator) over base classes. Never inherit just to reuse code.
- **Polymorphism**: replace growing `switch`/`if` chains on a type or status with a strategy or a lookup table when
  new cases keep being added. A small, stable `switch` (like mapping `AssignOutcome` to HTTP) is fine.
- Value objects and DTOs are immutable `record`s.

## SOLID
| Principle | Meaning | In FieldTask |
|---|---|---|
| **S**ingle responsibility | One reason to change | Controller = HTTP mapping, service = business rules, DbContext = persistence. A service that also formats CSV or calls Gemini directly is doing two jobs. |
| **O**pen/closed | Add behaviour without editing stable code | New AI capability = new service behind an interface, not more branches in `AiSuggestionService`. |
| **L**iskov substitution | Any implementation can replace its interface | `FakeClock` and the stub HTTP handler must behave like the real ones (same contracts, same exceptions). |
| **I**nterface segregation | Small, focused interfaces | `ITaskSearchService` is separate from `ITaskService`; do not grow one "god" interface. |
| **D**ependency inversion | Depend on abstractions, injected | Constructor injection via DI; never `new` a service or call `DateTime.UtcNow` / `HttpClient` directly. |

Also: **DRY** for knowledge, not for look-alike code (duplicating two lines beats a wrong abstraction), **KISS**, **YAGNI**
(no extension points nobody asked for), **high cohesion, low coupling**, **composition over inheritance**,
**Law of Demeter** (avoid `a.B.C.D` chains).

## DSA and Big-O
- State the time and space complexity of any loop over data that can grow (tasks, notes, technicians, embeddings).
- Pick the structure for the access pattern:
  - `Dictionary`/`HashSet` for lookups and membership: O(1) instead of O(n) `List.Contains` inside a loop (that is O(n^2)).
  - `List` for ordered iteration; `Queue` for FIFO work; `PriorityQueue` for top-K instead of sorting everything.
  - Sorting is O(n log n); do it once, not inside a loop.
- **Push work to the database**: filtering, counting (`GROUP BY`), sorting and paging belong in SQL with an index,
  not after `ToListAsync()` in memory. Every list endpoint is paged with a bounded page size.
- N+1 queries are an algorithm problem: one query per row is O(n) round trips. Use `Include` or a projection.
- **Worked example**: `TaskSearchService` loads every task embedding and computes cosine similarity in memory:
  O(n * d) time and memory for n tasks of dimension d, then sorts O(n log n). Fine for hundreds of tasks; at scale use a
  top-K heap and, beyond that, a vector index. Say this kind of trade-off out loud in designs.

## ACID, transactions and concurrency
- **Atomicity**: one `SaveChangesAsync` is one transaction. When one use case needs several saves or several
  aggregates, wrap them in an explicit transaction (`db.Database.BeginTransactionAsync`) or restructure to one save.
- **Consistency**: enforce invariants in the database too: `NOT NULL`, foreign keys, unique indexes, check constraints
  in the EF configuration and migration, not only in C#.
- **Isolation**: SQL Server defaults to READ COMMITTED. Know the anomalies: dirty read, non-repeatable read, phantom,
  **lost update**. FieldTask prevents lost updates with optimistic concurrency (`RowVersion` -> 409 Conflict);
  keep that for every update to a shared row. Read-then-write without a concurrency token is a bug.
- **Durability**: once committed it survives restarts; never report success to the client before the commit.
- Never call external services (Gemini) inside an open transaction: it holds locks while waiting on the network.
- Idempotency: retried requests (network failures, offline sync) must not create duplicates.

## Clean code
- Names say intent (`overdueTasks`, not `list2`); booleans read as questions (`isOverdue`).
- Small functions that do one thing at one level of abstraction; early returns over deep nesting.
- No magic numbers: named constants (`SimilarityThreshold = 0.80`).
- Comments explain **why**, not what. Delete dead code; do not comment it out.
- `async` all the way with `CancellationToken`; no `.Result`/`.Wait()`.

## Errors
- Expected outcomes are values (outcome enums); exceptions are for the unexpected.
- Validate at the boundary (DTOs, model output), trust inside. Fail fast with a clear message.
- Never swallow exceptions silently; log with context (correlation id is automatic) and map to `ProblemDetails`.

## Testability
- If something is hard to test, the design is usually wrong (hidden dependency, too many responsibilities).
- Deterministic tests: `FakeClock`, fakes for HTTP, a throwaway database. Test behaviour, not private details.

## When reviewing
Report `severity | file:line | principle | problem | suggested fix`, for example:
`should-fix | SomeService.cs:42 | ACID/lost update | update without RowVersion check | load with RowVersion, return 409`.
Do not demand patterns for their own sake: a finding must show the concrete cost (bug, slowness, hard to change or test).
