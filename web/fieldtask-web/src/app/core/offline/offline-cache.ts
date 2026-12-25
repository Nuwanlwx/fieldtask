import { InjectionToken } from '@angular/core';
import type { Clock } from '../clock';
import type { NotificationService } from '../notifications/notification.service';
import type { TaskDetailDto, TaskListItemDto } from '../models/task.models';
import { isQuotaExceeded, type OfflineDbSource } from './db/offline-db';
import { entityKey, type CachedTask, type TaskSnapshot } from './db/offline-db.models';

export interface OfflineCache {
  getTask(key: string): Promise<CachedTask | undefined>;
  /** Views (server + optimistic ops) of the tasks assigned to me, for the offline list. */
  listAssigned(): Promise<TaskSnapshot[]>;
  putServerTask(
    dto: TaskListItemDto | TaskDetailDto,
    flags: { assigned?: boolean; detail?: boolean },
  ): Promise<void>;
  /** US-2.6: replace the assigned set; keepKeys = keys that still have queued ops. */
  replaceAssigned(items: TaskListItemDto[], keepKeys: ReadonlySet<string>): Promise<void>;
  setView(key: string, view: TaskSnapshot): Promise<void>;
  /** temp-id hook (slice 2). */
  remapKey(from: string, to: string): Promise<void>;
  getMeta<T>(key: string): Promise<T | undefined>;
  setMeta<T>(key: string, value: T): Promise<void>;
}

/** Provided by provide-offline (B9/B12) and by the offline test bed; no default factory. */
export const OFFLINE_CACHE = new InjectionToken<OfflineCache>('OFFLINE_CACHE');

export const CACHE_FULL_MESSAGE =
  'Offline storage is full; some tasks may not be available offline';

function toKey(dto: TaskListItemDto | TaskDetailDto): string {
  return entityKey({ kind: 'server', id: dto.id });
}

/** A list item has no notes; keep the notes of an earlier detail fetch rather than dropping them. */
function mergeServer(dto: TaskListItemDto | TaskDetailDto, previous?: TaskSnapshot): TaskSnapshot {
  const next: TaskSnapshot = { ...dto };
  if (!('notes' in dto) && previous?.notes) next.notes = previous.notes;
  return next;
}

export class DexieOfflineCache implements OfflineCache {
  constructor(
    private readonly source: OfflineDbSource,
    private readonly notifications: Pick<NotificationService, 'show'>,
    private readonly clock: Clock,
  ) {}

  getTask(key: string): Promise<CachedTask | undefined> {
    return this.source.current().tasks.get(key);
  }

  async listAssigned(): Promise<TaskSnapshot[]> {
    const rows = await this.source.current().tasks.where('assignedToMe').equals(1).toArray();
    return rows.map((row) => row.view);
  }

  putServerTask(
    dto: TaskListItemDto | TaskDetailDto,
    flags: { assigned?: boolean; detail?: boolean },
  ): Promise<void> {
    const db = this.source.current();
    const key = toKey(dto);
    return this.guard(() =>
      db.transaction('rw', db.tasks, db.outbox, async () => {
        const existing = await db.tasks.get(key);
        const hasOps = (await db.outbox.where('entityKey').equals(key).count()) > 0;
        const server = mergeServer(dto, existing?.server);
        const row: CachedTask = {
          key,
          server,
          // A queued op means the view holds the user's intent; the engine recomputes it.
          view: hasOps && existing ? existing.view : server,
          assignedToMe:
            flags.assigned === undefined ? (existing?.assignedToMe ?? 0) : flags.assigned ? 1 : 0,
          detailCached:
            flags.detail === undefined ? (existing?.detailCached ?? 0) : flags.detail ? 1 : 0,
          cachedAt: this.clock.now(),
        };
        await db.tasks.put(row);
      }),
    );
  }

  /** O(n + m) time and memory for n cached rows and m incoming items, in one transaction. */
  replaceAssigned(items: TaskListItemDto[], keepKeys: ReadonlySet<string>): Promise<void> {
    const db = this.source.current();
    return this.guard(() =>
      db.transaction('rw', db.tasks, async () => {
        const now = this.clock.now();
        const existing = new Map((await db.tasks.toArray()).map((row) => [row.key, row]));
        const incoming = new Set<string>();
        const puts: CachedTask[] = [];

        for (const item of items) {
          const key = toKey(item);
          incoming.add(key);
          const previous = existing.get(key);
          const server = mergeServer(item, previous?.server);
          puts.push({
            key,
            server,
            view: previous && keepKeys.has(key) ? previous.view : server,
            assignedToMe: 1,
            detailCached: previous?.detailCached ?? 0,
            cachedAt: now,
          });
        }

        const deletes: string[] = [];
        for (const row of existing.values()) {
          if (incoming.has(row.key)) continue;
          if (row.detailCached === 0 && !keepKeys.has(row.key)) {
            deletes.push(row.key);
          } else if (row.assignedToMe === 1) {
            puts.push({ ...row, assignedToMe: 0 });
          }
        }
        await db.tasks.bulkDelete(deletes);
        await db.tasks.bulkPut(puts);
      }),
    );
  }

  setView(key: string, view: TaskSnapshot): Promise<void> {
    const db = this.source.current();
    return this.guard(async () => {
      await db.tasks.update(key, { view });
    });
  }

  remapKey(from: string, to: string): Promise<void> {
    const db = this.source.current();
    return this.guard(() =>
      db.transaction('rw', db.tasks, async () => {
        const row = await db.tasks.get(from);
        if (!row) return;
        await db.tasks.delete(from);
        await db.tasks.put({ ...row, key: to });
      }),
    );
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    return (await this.source.current().meta.get(key))?.value as T | undefined;
  }

  setMeta<T>(key: string, value: T): Promise<void> {
    const db = this.source.current();
    return this.guard(async () => {
      await db.meta.put({ key, value });
    });
  }

  /** Cache writes are best effort: on quota tell the user and keep the app running. */
  private async guard(write: () => Promise<unknown>): Promise<void> {
    try {
      await write();
    } catch (error) {
      if (!isQuotaExceeded(error)) throw error;
      this.notifications.show(CACHE_FULL_MESSAGE);
    }
  }
}
