---
name: offline-sync
description: How to add an offline write operation to FieldTask (one handler, one idempotent endpoint, contract tests) without changing the sync engine. Use when implementing or reviewing offline slices 2-3 (create with temp ids, assign, add note) or any new outbox op.
---

# Adding an offline op (FieldTask)

Read first: `docs/adr/0001-offline-sync.md` and `docs/design/offline-indexeddb.md` sections 2.5, 2.6, 3.4, 4.2.
Rule: a new op never edits `core/offline/sync.service.ts`, `conflict-resolution.ts`, the `sync` NgRx feature, the
indicators or the conflict dialog. If you believe you must, stop and raise a design change with the human.

## Backend checklist
- [ ] Endpoint under `api/v1/tasks/...` per the dotnet-api-conventions skill; thin controller, outcome enum in the service.
- [ ] Returns `TaskDetailDto` (200, or 201 for create) so the client can store server truth.
- [ ] Updates of existing rows take `[Required, Length(8, 8)] byte[] RowVersion`, force `IsModified` on changed columns,
      and map conflicts with `this.ConcurrencyConflict(current)` (body carries `current`). No hand-written 409.
- [ ] `[Idempotent]` on the action. Do not change `IdempotencyFilter` or `IdempotencyStore`. Never on GETs or `/suggest`.
- [ ] Authorization on the resource (can this user touch this task?), evaluated on the server's current state.
- [ ] Tests (`AuthApiFactory`): missing key 400, replay with `Idempotency-Replayed`, same key different body 422,
      409 has `correlationId` and `current`, 403 for a user without access, happy path. EF migration if the model changed.

## Frontend checklist
- [ ] `core/task-api.service.ts`: one method taking `idempotencyKey`, setting the `Idempotency-Key` header and
      `context: syncRequestContext()`.
- [ ] `core/offline/ops/<name>.handler.ts` implementing `OfflineOpHandler<P, TaskDetailDto>`:
      `type` (unique string), `send` (one call, no catch), and pure `applyOptimistic`, `onSuccess`, `describeConflict`
      (plain-text fields), `rebase`.
- [ ] Temp ids (create): `entityRef = { kind: 'temp', id: <uuid> }`; `applyOptimistic` accepts a `null` view;
      `onSuccess` returns `idMapping`. Later ops for that entity use `dependsOn`, the engine remaps them.
- [ ] Register with one line in `core/offline/provide-offline.ts`: `provideOfflineOpHandler(XxxHandler)`.
- [ ] Spec `<name>.handler.spec.ts` calls `runOfflineHandlerContract('<name>', setup)`. Do not skip cases.
- [ ] Effect enqueues with `sync.enqueue('<type>', entityRef, payload)`; the UI validates input before enqueuing.
- [ ] Payload is plain JSON (IndexedDB storable); never put tokens or passwords in it.
- [ ] Dexie schema change only if a new store/index is truly needed: append a version to `OFFLINE_DB_VERSIONS`, never edit
      a shipped one, add an upgrade test.

## Done means
- `dotnet test` and `npm test -- --watch=false` pass (run them; report real output).
- Contract suite and `sync.extensibility.spec.ts` green.
- `git diff --stat` shows no change to `core/offline/sync.service.ts` or `conflict-resolution.ts`.
