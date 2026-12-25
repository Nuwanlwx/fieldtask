/** Human label for an entity key ('server:12' -> 'Task #12'). Only tasks exist in slice 1. */
export function entityLabel(entityKey: string): string {
  const match = /^server:(\d+)$/.exec(entityKey);
  return match ? `Task #${match[1]}` : 'Item not yet synced';
}
