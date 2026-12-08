---
name: secure-coding
description: Security checklist and threat model for FieldTask - ASP.NET Core JWT auth and policies, EF Core, CORS, secrets, Angular, Azure, and LLM/Gemini risks (prompt injection, output validation, cost). Use when designing or reviewing auth, user input, AI features, config or infra, and before every release.
---

# Secure Coding & Security Review (FieldTask)

## Threat model (designs)
STRIDE per data flow (browser -> API -> SQL Server / Gemini): Spoofing, Tampering, Repudiation, Information disclosure,
Denial of service, Elevation of privilege. Table: threat | mitigation | status.

## API checklist
- [ ] Every controller/action is `[Authorize]`; role-sensitive actions use a policy (`ManagerOnly`); no `[AllowAnonymous]` except login.
- [ ] Authorization is checked on the resource, not just the role (can this user touch this task?).
- [ ] JWT: issuer/audience/lifetime/signing key validated; key from configuration secrets, at least 32 bytes; short expiry.
- [ ] Passwords hashed with a strong algorithm; login rate-limited; no user enumeration in error messages.
- [ ] EF Core: LINQ or parameterized `FromSql`; never string-concatenated SQL (`FromSqlRaw` with interpolation is a finding).
- [ ] DTO validation (data annotations / validator) on every input; paging bounds clamped (`pageSize`).
- [ ] No over-posting: entities are never bound directly from requests.
- [ ] Errors: `ProblemDetails` only, no exception messages or stack traces; correlation id present.
- [ ] Logging: no tokens, passwords, API keys or full complaint text containing PII in logs.
- [ ] CORS: explicit origins from config, never `AllowAnyOrigin` with credentials.
- [ ] Secrets: nothing in `appsettings*.json`, `launchSettings.json`, Dockerfiles, Bicep params or git history.
- [ ] Dependencies: `dotnet list api/FieldTask.slnx package --vulnerable --include-transitive` and `npm audit --omit=dev`.

## Angular checklist
- [ ] No `bypassSecurityTrust*` / `innerHTML` with untrusted data (AI output counts as untrusted).
- [ ] Token storage and interceptor attach the token only to the API origin.
- [ ] Route guards are UX only; the API enforces authorization.

## AI / LLM checklist (Gemini suggest + embeddings)
- [ ] User text is treated as data: the prompt-injection guard is in place, and the system instructions are not overridable.
- [ ] Model output is validated (`TaskDraftValidator`) before use; invalid output gives a clean error, not a 500.
- [ ] Human-confirm gate kept: the AI never writes to the DB directly.
- [ ] Rate limit and timeouts on AI endpoints; retries only for transient errors; cost and quota considered.
- [ ] No secrets or other users' data sent to the model beyond what's needed.

## Infra / CI checklist
- [ ] GitHub secrets for ACR and Azure creds; least-privilege service principal; no secrets echoed in logs.
- [ ] Container Apps: secrets as Container App secrets or Key Vault refs, HTTPS only, non-root container user.

## Output
`docs/security/<feature-or-date>.md`: findings with severity (Critical/High/Medium/Low), `file:line`, evidence and fix.
Critical/High block release. Report only evidenced findings; mark guesses as "to verify".
