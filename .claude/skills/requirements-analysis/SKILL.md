---
name: requirements-analysis
description: Turn a FieldTask feature request into user stories with testable acceptance criteria. Use when starting a new feature or when acceptance criteria are missing.
---

# Requirements Analysis (FieldTask)

Actors already in the system: **Technician**, **Manager** (role `Manager`, can delete tasks), and the **AI assistant**
(drafts only; a human always confirms). Read `README.md` and `docs/requirements/` first to stay consistent.

## Process
1. Restate the goal in one sentence: who benefits and why.
2. Write user stories: `As a <Technician|Manager>, I want ..., so that ...`, each with MoSCoW priority.
3. Acceptance criteria in Given/When/Then. Include the API behaviour (status codes: 400/401/403/404/409/429)
   and the UI behaviour (loading, error and empty states).
4. Non-functional: authorization (which role), rate limits, logging/correlation id, performance, accessibility.
5. If AI is involved: what the model may and may not do, the human-confirm step, failure behaviour when Gemini
   is down or returns bad output, cost/quota impact.
6. Scope: In / Out / Later. Open questions: never invent business rules, list them.

## Output
`docs/requirements/<feature-slug>.md`:
```markdown
# <Feature>
## Goal
## User stories
### US-1 <title> (Must)
- Given ... When ... Then ...
## Non-functional requirements
## Out of scope
## Open questions / assumptions
```
Every criterion must be testable by an xUnit or Vitest test, or a short manual check.
