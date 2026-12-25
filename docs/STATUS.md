# Status

Kept up to date by the orchestrator agent.

| Feature | Phase | Done | Next | Blockers |
|---|---|---|---|---|
| Offline mode (IndexedDB) - slice 1 of 3 (1a backend, 1b frontend) | 1b Implement (1a committed: 55fc323, 66dda46) | 1a done; B1 done (uncommitted): dexie, fake-indexeddb, @angular/service-worker 22.1.7, PWA files, SW disabled until B12, test-setup.ts | B3 done (uncommitted, 37/37 web tests); commit B3, then B4 (Dexie DB, outbox, cache) | Web tests not in CI (follow-up) |

## Resume notes: Offline mode slice 1 (read this after /clear)
- Branch: `feature/offline-indexeddb`. Local only: no push, Azure is off. Smart App Control is off, so `dotnet test`/`dotnet ef` work.
- Docs: `docs/requirements/offline-indexeddb.md` (incl. Decisions), `docs/design/offline-indexeddb.md` (incl. Gate 1 decisions), `docs/adr/0001-offline-sync.md`, `.claude/skills/offline-sync/SKILL.md`.
- 1a (backend, A1-A10): DONE. Committed locally (55fc323 + follow-up fix commit). Reviews: docs/security/offline-indexeddb-1a.md, docs/test-reports/offline-indexeddb-1a*.md. Remaining nits are listed there (deferred).
- 1b (frontend, B1-B16 + H1/H2): B1 done, uncommitted. `ng add @angular/pwa` needed `@22.1.8` (CLI 22.1.8); service-worker pinned 22.1.7 to match core. Baseline cleanup done (uncommitted): app.spec.ts fixed (6/6), web/fieldtask-web/.gitattributes eol=lf, prettier --write; prettier check + build green. Both committed (a89c53d, fc69ba4). B2 done: offline flag (dev on, prod off per Gate 1 #9), CLOCK/ID_GENERATOR/RANDOM, rowVersion/ChangeTaskStatusDto/userId/technicianId types, allowedTargets(current, role, isMine, hasTechnician=true) mirroring TaskStatusTransitions.cs. B10 must pass hasTechnician. B2 committed 95694c8. B3 done: session has userId/technicianId (legacy = logged out), logout() vs expireSession() (401 keeps offline data), SYNC_REQUEST token; interceptor leaves sync 401/403 to the engine. Note for B9: userId -> null on expireSession must only stop() sync, never delete the DB (delete is B13 logout only). H1 (`sync.service.ts`) and H2 (conflict resolution) are written by the human; agents create stubs and failing specs for them.
