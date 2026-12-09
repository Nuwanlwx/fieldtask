# Working on FieldTask with Claude Code agents

## Start
Run `claude` in the repo root. `.claude/settings.json` makes the **orchestrator** the main agent.
To run a normal session without it, create `.claude/settings.local.json` (gitignored) with your own `"agent"` value, or remove `"agent"` from `.claude/settings.json`.

## Examples
- Full feature: *"New feature: managers can bulk-assign open tasks to a technician. Run the full SDLC."*
- Small fix: *"Bug: the task list keeps the old page number after a filter change. Fix it."*
- One phase: *"Security review of the AI suggest endpoint."* / *"Add an evaluation set for the suggest feature."*

## Agents (.claude/agents)
| Agent | Does | Main skills |
|---|---|---|
| orchestrator | Plans, delegates, enforces gates | - |
| requirements-analyst | User stories + acceptance criteria | requirements-analysis |
| architect | Design, API/EF/NgRx, tagged task list | system-design, secure-coding, conventions |
| backend-developer | `api/` code + xUnit tests | dotnet-api-conventions |
| frontend-developer | `web/` code + Vitest specs | angular-ngrx-conventions (+ frontend-design) |
| tester | Acceptance-criteria traceability | testing-strategy |
| security-reviewer | API, Angular, AI/LLM, infra review | secure-coding |
| code-reviewer | Conventions and correctness review | code-review-checklist |
| devops-engineer | CI, Docker, Bicep, release checklist | release-deployment |

`ai-feature-quality` is used for any Gemini/embedding work. `engineering-fundamentals` (OOP, SOLID, DSA, ACID, clean code) is loaded by the architect, both developers and the code-reviewer.

## Gates
1. After the design: human approves.
2. Before commit, push, real-DB migration or deploy: human approves. Pushing to `master` can deploy to Azure.
`git push`, `docker push`, `az containerapp/deployment/acr` and `gh workflow run` are denied in settings.

## Adding community skills
```powershell
npx skills add anthropics/skills --skill frontend-design
```
The frontend-developer agent picks up `frontend-design` when it is installed. Keep project skills in `.claude/skills/`
(committed); personal ones go in `~/.claude/skills/`.
