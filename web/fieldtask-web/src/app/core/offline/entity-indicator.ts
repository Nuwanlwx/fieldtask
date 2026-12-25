/** What an entity row shows (US-10.1). Text and icon are the UI's job; this is only the rule. */
export type EntityIndicator = 'pending' | 'failed' | 'conflict';

const PRECEDENCE: Record<EntityIndicator, number> = { pending: 1, failed: 2, conflict: 3 };

/** Precedence conflict > failed > pending (US-10.2). `null` when the entity has no queued op. */
export function strongestIndicator(states: Iterable<EntityIndicator>): EntityIndicator | null {
  let best: EntityIndicator | null = null;
  for (const state of states) {
    if (best === null || PRECEDENCE[state] > PRECEDENCE[best]) best = state;
  }
  return best;
}

/** One indicator per entity key from the queued ops. Time O(n), space O(k) for k entities. */
export function indicatorsByEntity(
  ops: Iterable<{ entityKey: string; status: EntityIndicator }>,
): Record<string, EntityIndicator> {
  const result: Record<string, EntityIndicator> = {};
  for (const op of ops) {
    const current = result[op.entityKey];
    result[op.entityKey] = current ? strongestIndicator([current, op.status])! : op.status;
  }
  return result;
}
