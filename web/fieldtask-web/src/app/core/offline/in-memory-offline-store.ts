import { BehaviorSubject, Observable, map } from 'rxjs';
import type { Clock } from '../clock';
import type { TaskDetailDto, TaskListItemDto } from '../models/task.models';
import {
  entityKey,
  type CachedTask,
  type OutboxOp,
  type TaskSnapshot,
} from './db/offline-db.models';
import type { OfflineCache } from './offline-cache';
import type { Outbox } from './outbox';
import type { IdMapping } from './ops/offline-op-handler';

// Used when OFFLINE_ENABLED is false: nothing here touches IndexedDB (US-1.2). Values are cloned
// on the way in and out so callers cannot mutate stored state, as with IndexedDB.
const copy = <T>(value: T): T => structuredClone(value);

export class InMemoryOfflineCache implements OfflineCache {
  private readonly tasks = new Map<string, CachedTask>();
  private readonly meta = new Map<string, unknown>();

  // outbox is only consulted to keep the optimistic view of entities with queued ops.
  constructor(
    private readonly clock: Clock,
    private readonly outbox: Pick<Outbox, 'forEntity'>,
  ) {}

  async getTask(key: string): Promise<CachedTask | undefined> {
    const row = this.tasks.get(key);
    return row ? copy(row) : undefined;
  }

  async listAssigned(): Promise<TaskSnapshot[]> {
    return [...this.tasks.values()].filter((r) => r.assignedToMe === 1).map((r) => copy(r.view));
  }

  async putServerTask(
    dto: TaskListItemDto | TaskDetailDto,
    flags: { assigned?: boolean; detail?: boolean },
  ): Promise<void> {
    const key = entityKey({ kind: 'server', id: dto.id });
    const existing = this.tasks.get(key);
    const hasOps = (await this.outbox.forEntity(key)).length > 0;
    const server: TaskSnapshot = copy({ ...dto });
    if (!('notes' in dto) && existing?.server.notes) server.notes = existing.server.notes;
    this.tasks.set(key, {
      key,
      server,
      view: hasOps && existing ? existing.view : copy(server),
      assignedToMe:
        flags.assigned === undefined ? (existing?.assignedToMe ?? 0) : flags.assigned ? 1 : 0,
      detailCached:
        flags.detail === undefined ? (existing?.detailCached ?? 0) : flags.detail ? 1 : 0,
      cachedAt: this.clock.now(),
    });
  }

  async replaceAssigned(items: TaskListItemDto[], keepKeys: ReadonlySet<string>): Promise<void> {
    const now = this.clock.now();
    const incoming = new Set<string>();
    const next = new Map(this.tasks);
    for (const item of items) {
      const key = entityKey({ kind: 'server', id: item.id });
      incoming.add(key);
      const previous = this.tasks.get(key);
      const server: TaskSnapshot = copy({ ...item });
      if (previous?.server.notes) server.notes = previous.server.notes;
      next.set(key, {
        key,
        server,
        view: previous && keepKeys.has(key) ? previous.view : copy(server),
        assignedToMe: 1,
        detailCached: previous?.detailCached ?? 0,
        cachedAt: now,
      });
    }
    for (const row of this.tasks.values()) {
      if (incoming.has(row.key)) continue;
      if (row.detailCached === 0 && !keepKeys.has(row.key)) next.delete(row.key);
      else if (row.assignedToMe === 1) next.set(row.key, { ...row, assignedToMe: 0 });
    }
    this.tasks.clear();
    next.forEach((row, key) => this.tasks.set(key, row));
  }

  async setView(key: string, view: TaskSnapshot): Promise<void> {
    const row = this.tasks.get(key);
    if (row) this.tasks.set(key, { ...row, view: copy(view) });
  }

  async remapKey(from: string, to: string): Promise<void> {
    const row = this.tasks.get(from);
    if (!row) return;
    this.tasks.delete(from);
    this.tasks.set(to, { ...row, key: to });
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    return this.meta.has(key) ? copy(this.meta.get(key) as T) : undefined;
  }

  async setMeta<T>(key: string, value: T): Promise<void> {
    this.meta.set(key, copy(value));
  }
}

export class InMemoryOutbox implements Outbox {
  private readonly ops = new Map<string, OutboxOp>();
  private nextSeq = 1;
  private readonly version = new BehaviorSubject(0);
  readonly changes$: Observable<void> = this.version.pipe(map(() => undefined));

  async add(op: OutboxOp): Promise<OutboxOp> {
    if (this.ops.has(op.opId)) throw new Error(`Duplicate opId ${op.opId}`);
    const stored = { ...copy(op), seq: this.nextSeq++ };
    this.ops.set(op.opId, stored);
    this.changed();
    return copy(stored);
  }

  async all(): Promise<OutboxOp[]> {
    return [...this.ops.values()].sort((a, b) => a.seq! - b.seq!).map(copy);
  }

  async update(op: OutboxOp): Promise<void> {
    if (op.seq === undefined) throw new Error('Cannot update an op that was never added');
    const existing = [...this.ops.values()].find((o) => o.seq === op.seq);
    if (existing && existing.opId !== op.opId) this.ops.delete(existing.opId);
    this.ops.set(op.opId, copy(op));
    this.changed();
  }

  async remove(opIds: string[]): Promise<void> {
    for (const id of opIds) this.ops.delete(id);
    this.changed();
  }

  async forEntity(key: string): Promise<OutboxOp[]> {
    return (await this.all()).filter((op) => op.entityKey === key);
  }

  async remapEntity(mapping: IdMapping): Promise<void> {
    const from = entityKey(mapping.from);
    for (const [id, op] of this.ops) {
      if (op.entityKey === from) {
        this.ops.set(id, { ...op, entityRef: copy(mapping.to), entityKey: entityKey(mapping.to) });
      }
    }
    this.changed();
  }

  private changed(): void {
    this.version.next(this.version.value + 1);
  }
}
