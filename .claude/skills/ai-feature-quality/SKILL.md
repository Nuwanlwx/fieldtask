---
name: ai-feature-quality
description: Build and evaluate FieldTask's AI features (Gemini task suggestion, embeddings/duplicate search, future agents) - prompt and tool-schema changes, output validation, evaluation sets, failure handling, cost. Use when touching AiSuggestionService, EmbeddingService, TaskSearchService, TaskDraftValidator, or adding a new AI capability.
---

# AI Feature Quality (FieldTask)

Read the "AI task suggestion" section of `README.md` first. It lists the design decisions and known gaps.

## Non-negotiables
- **Human-confirm gate**: AI returns drafts; only an explicit user action writes data.
- **Untrusted in, untrusted out**: complaint text can contain injected instructions; model output can be malformed or hostile.
  Validate with `TaskDraftValidator` (lengths, allowed priority values, no markup) and fail with a clear 4xx/5xx `ProblemDetails`.
- **Forced structure**: keep function calling with `mode = "ANY"` pinned to the declared function; schema changes must update
  the DTO, the validator and the tests together.
- **Resilience**: timeouts, transient-only retries with backoff, typed exceptions (`AiExceptions.cs`) mapped to status codes.
- **Cost**: endpoint rate-limited per user; no AI calls in loops without a cap.

## Evaluation set (fills the README gap "no evaluation set")
- Keep cases in `api/FieldTask.Tests/AiEval/cases.json`: `{ input, expectedPriority, mustMention[], mustNotContain[] }`,
  including injection attempts ("ignore previous instructions..."), empty or huge input, non-English, and duplicates.
- Unit tests run the validator and parsing against recorded model responses (`StubHttpMessageHandler`), so they are deterministic.
- An optional live eval run (opt-in, e.g. an env var `RUN_LIVE_AI_EVAL=1`, never in CI by default) calls Gemini and reports a
  pass rate. Compare before and after any prompt change.

## Embeddings / duplicate search
- Threshold changes (currently 0.80) need eval evidence. Note the O(n·d) in-memory scan, and the backfill gap for tasks with
  `EmbeddingJson = NULL`.

## Output
In the design or PR notes: what changed in the prompt/schema, eval results before and after, and new failure modes considered.
