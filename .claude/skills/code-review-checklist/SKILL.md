---
name: code-review-checklist
description: Review FieldTask code changes for correctness, consistency with project conventions (CLAUDE.md), tests and maintainability. Use after a task is implemented and before merge.
---

# Code Review Checklist (FieldTask)

Look at `git diff master...HEAD` (and uncommitted changes with `git diff`).

1. **Matches design and acceptance criteria**: anything missing or extra?
2. **Correctness**: null/empty, paging bounds, async with `CancellationToken` passed through, concurrency (409), error paths.
3. **Backend conventions**: thin controllers, outcome enums, `IClock`, `ProblemDetails`, DI registration, migration included
   for model changes, `[Authorize]` present, no `.Result`/`.Wait()`.
4. **EF Core**: no N+1 queries (`Include`/projection), `AsNoTracking` for reads, no unbounded queries.
5. **Frontend conventions**: standalone + `inject()`, `selectSignal`, HTTP only in api services, effects handle failure
   actions, no subscriptions leaking, Prettier-clean.
6. **Tests**: new behaviour tested at the right level; fakes instead of real Gemini; tests deterministic.
7. **Docs**: README updated when middleware, auth, logging, AI behaviour or the run instructions change.
8. **Security**: quick pass with the secure-coding skill.

## Output
`severity | file:line | problem | suggested fix`, with severity blocker / should-fix / nit.
End with a verdict: **Approved** or **Changes requested**.
