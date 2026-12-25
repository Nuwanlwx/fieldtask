# ADR 0001: Offline writes via an outbox, idempotency keys and explicit conflict resolution

- Status: Proposed (Gate 1, 2026-12-20)
- Context documents: `docs/requirements/offline-indexeddb.md`, `docs/design/offline-indexeddb.md`

## Context
Field technicians lose connectivity. Slice 1 lets them change a task's status offline; slices 2 and 3 add offline create
(temporary ids), assign and add note. Writes made offline are sent later, possibly more than once (timeouts, tab crashes),
possibly after someone else changed the same task. The team wants each later op to cost one handler, one endpoint and a
contract test, with no change to the sync engine.

## Decision
1. **Outbox in IndexedDB.** Every write, online or offline, is first stored in a per-user Dexie database
   (`fieldtask-<userId>`) and applied optimistically to a local view. One code path for online and offline.
2. **Client-generated idempotency keys.** Each op gets a UUID at enqueue time, sent as `Idempotency-Key`. The API's
   reusable `[Idempotent]` resource filter stores the first completed (2xx/4xx) response per unique `(UserId, Key)` with a
   request hash: same body -> replay, different body -> 422, 5xx -> not stored, keys expire after 24 h.
3. **No silent last-write-wins.** Writes to existing rows carry `RowVersion`; a mismatch returns 409 through one shared
   helper whose body includes the server's `current` entity. The user explicitly chooses "keep mine" (rebase on the new
   rowVersion, new key) or "discard mine". Nothing resends a conflicted op without that choice.
4. **Handler registry.** A sync engine (`sync.service.ts`) drains the outbox in creation order, blocking only later ops for
   the same task, single tab via Web Locks. All op-specific knowledge (HTTP call, optimistic change, success mapping,
   conflict description, rebase, temp-id mapping) lives in `OfflineOpHandler` implementations registered through the
   `OFFLINE_OP_HANDLERS` multi-provider. The engine contains no op-type branches.

## Consequences
- Positive: retries are safe; new ops do not change the engine (open/closed); every handler is tested by the same contract
  suite; conflicts are visible and auditable in the UI.
- Negative: a new table and cleanup job on the server; two transactions (business write, then response record) leave a
  small window where a retry re-executes, which `RowVersion` turns into a 409 rather than a double apply; ops replayed
  after key expiry rely on `RowVersion` (creates in slice 2 have none, so retention must be revisited there); cached data
  in IndexedDB is unencrypted.
- The 401 handling of sync requests differs from ordinary requests (pause instead of logout).

## Alternatives rejected
Service-worker API caching (not per-user), Background Sync API (browser support, out of scope), server-side merge or
last-write-wins (decision 7), idempotency as middleware (pipeline change, not opt-in), a single transaction around claim
and action (would hold a transaction across Gemini calls in slice 2), a generic sync framework (YAGNI beyond the planned ops).
