# Code review: offline mode slice 1a (backend)

Reviewer: code-reviewer agent, 2026-12-25 (saved by the orchestrator; the reviewer is read-only).
Verdict: **Changes requested**: 1 Blocker, 2 Should-fix, 5 Nit. Build 0/0; tests 213/213.

## Blocker
- **CR-B1** `Program.cs:19-22, :108`: `preserveStaticLogger: true` silently drops the Serilog request summary line
  ("HTTP GET /x responded 200 in N ms"). `UseSerilogRequestLogging()` writes to the static `Log.Logger` unless
  `RequestLoggingOptions.Logger` is set. Reproduced in a throwaway app.
  Fix: `app.UseSerilogRequestLogging(o => o.Logger = app.Services.GetRequiredService<Serilog.ILogger>());`, correct the
  comment, and add a test that asserts the "responded" line reaches a `CapturingLogSink`.

## Should-fix
- **CR-S1** `Idempotency/IdempotencyStore.cs` (`CompleteAsync` ~95, `AbandonAsync` ~105): Complete/Abandon are not
  fenced to the claim owner, so a stale request can delete or overwrite a takeover's claim. Fix: an owner token
  (Guid column or the `LockedUntil` value) in the WHERE clause, plus a stale-owner test. (Same as security S3.)
- **CR-S2** `Idempotency/IdempotencyFilter.cs:185-199`: the body is buffered with no cap (Kestrel limit is 30 MB).
  Fix: `[RequestSizeLimit]` on the status action, or `EnableBuffering` with a limit and 413. (Same as security S1.)

## Nit
- **CR-N1** `TasksController.cs:100-104`: the 401 check is dead code, because the filter already returns 401. Remove it, or comment it as defensive.
- **CR-N2** `TaskService.cs:167`, `ITaskService.cs:33`: `TransitionNotAllowed` builds a DTO that is never used. Return null and fix the comment, or add `current` to the 422.
- **CR-N3** `UserClaims.cs:12-16`: the `technicianId` claim stays valid for 8 hours after a relink or delete. Document this in the README, or compare against the DB.
- **CR-N4** Tests use `DateTime.UtcNow` (Slice1aGapTests.cs:473, :536; ChangeStatusEndpointTests.cs:186; IdempotencyFilterTests.cs:279). This is harmless.
- **CR-N5** `AuthApiFactory.cs` using order. `Slice1aGapTests.cs` (843 lines) could be split by topic.

## Conformance (no findings)
- Controllers are thin, outcome enums are exhaustive, ProblemDetails carries `correlationId`, and production code uses `IClock`.
- The middleware order is unchanged, and the migrations match the model with a correct `Down`.
- The claim-then-execute logic is sound, the tests use gates rather than sleeps, and the README matches the code.

## Re-review (loop 1), 2026-12-25: **Approve**
- CR-B1, CR-S1, CR-S2: resolved. CR-N1..N3: done, no regressions. Rate-limit refactor, assign rule (option B) and README: correct.
- New nits only:
  - `IdempotencyOptions.MaxRequestBytes` Range allows up to 1 MB, but `[RequestSizeLimit]` is a fixed 16 KB ceiling. Cap the Range, or document it.
  - Assign: 404 vs 403 still reveals which task ids exist. This is accepted.
