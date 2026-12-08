---
name: system-design
description: Produce a technical design for a FieldTask feature (API contract, EF model and migration, NgRx state, task breakdown). Use after requirements are approved and before coding.
---

# System Design (FieldTask)

Read `CLAUDE.md`, the requirement file, the relevant `README.md` sections, and the code you will touch. Reuse the existing patterns.

## Design document sections
1. **Approach**: one paragraph.
2. **API**: route under `api/v1/...`, method, request/response DTO records, `ProblemDetails` errors, `[Authorize]`/policy, rate-limit policy if any.
3. **Service layer**: interface + implementation in `Services/`, outcome enum for multi-result operations, DI registration in `Program.cs`.
4. **Data**: entity changes in `Domain/Entities`, `FieldTaskDbContext` config, migration name, backfill for existing rows, concurrency (`RowVersion`).
5. **Frontend**: route, standalone components, NgRx feature (actions/reducer/effects/selectors), `core/*-api.service.ts` changes, models in `core/models`.
6. **AI** (if any): prompt, function/tool schema, validation, fallbacks, cost; it must keep the human-confirm gate.
7. **Security**: STRIDE table (see the secure-coding skill).
8. **Infra**: new config keys/secrets (and where they come from in Azure), Bicep changes, CI changes.
9. **Alternatives considered**.
10. **Task breakdown**: ordered and small, each tagged `[backend]`, `[frontend]`, `[infra]` or `[test]`, with the files it touches, so independent tasks can run in parallel.

## Output
`docs/design/<feature-slug>.md`. For a decision worth keeping long term, also propose a README section
(the project's existing ADR style) or `docs/adr/NNNN-<title>.md`.
Prefer the simplest design. No new NuGet/npm package without a stated reason.
