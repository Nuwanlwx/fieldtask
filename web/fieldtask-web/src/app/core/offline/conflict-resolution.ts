/**
 * HUMAN-OWNED (task H2): this file is a compiling STUB. Every body throws on purpose so the
 * specs fail until the logic is written. Do not add logic here from an agent.
 *
 * Your target (must pass without edits to the spec): conflict-resolution.spec.ts, which tests
 * these functions directly and end to end through SyncService.resolveConflict (H1 must be done
 * for the end-to-end cases). Design: docs/design/offline-indexeddb.md section 3.6.
 *
 * Contract:
 *  - keepMine: payload = handler.rebase(payload, op.conflict.current), NEW idempotencyKey from
 *    deps.newId(), status 'pending', attempts 0, nextAttemptAt 0 (due now), conflict cleared. The
 *    opId stays (dependents point at it). Persisting is all it does; SyncService.resolveConflict
 *    triggers the drain afterwards.
 *  - discardMine: removes the op and, transitively, every op whose dependsOn chain leads to it,
 *    then sets the cached view to the server truth replayed with the remaining ops of that entity
 *    (none of its own are left, so view = server).
 *  - Only keepMine ever turns a 'conflict' op into 'pending' (US-9.6).
 *  - Behaviour for an unknown or non-conflict opId is NOT decided yet (see the it.todo in the
 *    spec); resolveConflict must settle that before these functions are final.
 */
import type { OfflineCache } from './offline-cache';
import type { OutboxOp } from './db/offline-db.models';
import type { OfflineOpHandler } from './ops/offline-op-handler';
import type { Outbox } from './outbox';

export interface ConflictResolutionDeps {
  outbox: Outbox;
  cache: OfflineCache;
  /** Op handlers by `type` (the engine builds this Map once from OFFLINE_OP_HANDLERS). */
  handlers: ReadonlyMap<string, OfflineOpHandler<any, any>>;
  /** ID_GENERATOR: source of the new idempotency key. */
  newId: () => string;
}

const NOT_IMPLEMENTED = 'Not implemented (H2)';

function notImplemented(): never {
  throw new Error(NOT_IMPLEMENTED);
}

/**
 * Pure: opIds of `rootOpId` plus every op that depends on it, directly or through other ops.
 * Order is not significant. Ops of other entities and unrelated ops are never included.
 */
export function dependentChain(ops: readonly OutboxOp[], rootOpId: string): string[] {
  void [ops, rootOpId];
  return notImplemented();
}

/** "Keep mine" (US-9.2): re-queue the conflicted op on the server's newer version, new key. */
export function keepMine(deps: ConflictResolutionDeps, opId: string): Promise<void> {
  void [deps, opId];
  return notImplemented();
}

/** "Discard mine" (US-9.3): drop the op and its dependents, show the server version. */
export function discardMine(deps: ConflictResolutionDeps, opId: string): Promise<void> {
  void [deps, opId];
  return notImplemented();
}
