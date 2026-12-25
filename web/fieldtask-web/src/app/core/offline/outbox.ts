import { InjectionToken } from '@angular/core';
import { Observable } from 'rxjs';
import { liveQuery } from 'dexie';
import { isQuotaExceeded, type OfflineDbSource } from './db/offline-db';
import { StorageFullError, entityKey, type OutboxOp } from './db/offline-db.models';
import type { IdMapping } from './ops/offline-op-handler';

export interface Outbox {
  /** Durable before it resolves; assigns `seq`. Rejects with StorageFullError if it cannot be stored. */
  add(op: OutboxOp): Promise<OutboxOp>;
  /** Ordered by seq (creation order). */
  all(): Promise<OutboxOp[]>;
  update(op: OutboxOp): Promise<void>;
  remove(opIds: string[]): Promise<void>;
  forEntity(entityKey: string): Promise<OutboxOp[]>;
  /** Rewrites entityRef/entityKey of every op of the mapped entity (temp -> server, slice 2). */
  remapEntity(mapping: IdMapping): Promise<void>;
  /** Emits once on subscribe, then after every change (Dexie: also for writes from other tabs). */
  changes$: Observable<void>;
}

/** Provided by provide-offline (B9/B12) and by the offline test bed; no default so nothing opens IndexedDB by accident. */
export const OUTBOX = new InjectionToken<Outbox>('OUTBOX');

export class DexieOutbox implements Outbox {
  readonly changes$ = new Observable<void>((subscriber) => {
    const db = this.source.current();
    const subscription = liveQuery(() => db.outbox.toArray()).subscribe({
      next: () => subscriber.next(),
      error: (error) => subscriber.error(error),
    });
    return () => subscription.unsubscribe();
  });

  constructor(private readonly source: OfflineDbSource) {}

  async add(op: OutboxOp): Promise<OutboxOp> {
    const db = this.source.current();
    const { seq: _ignored, ...row } = op;
    const seq = await this.writeWithEviction(() => db.outbox.add(row as OutboxOp));
    return { ...op, seq };
  }

  all(): Promise<OutboxOp[]> {
    return this.source.current().outbox.orderBy('seq').toArray();
  }

  async update(op: OutboxOp): Promise<void> {
    if (op.seq === undefined) throw new Error('Cannot update an op that was never added');
    const db = this.source.current();
    await this.writeWithEviction(() => db.outbox.put(op));
  }

  async remove(opIds: string[]): Promise<void> {
    await this.source.current().outbox.where('opId').anyOf(opIds).delete();
  }

  forEntity(key: string): Promise<OutboxOp[]> {
    return this.source.current().outbox.where('entityKey').equals(key).sortBy('seq');
  }

  async remapEntity(mapping: IdMapping): Promise<void> {
    const db = this.source.current();
    await db.outbox
      .where('entityKey')
      .equals(entityKey(mapping.from))
      .modify({ entityRef: mapping.to, entityKey: entityKey(mapping.to) });
  }

  /**
   * The outbox outranks the read cache: on quota evict cache rows that are not assigned to me and
   * have no queued ops, retry once, then give up loudly so the UI never says "saved" for a lost write.
   */
  private async writeWithEviction(write: () => Promise<number>): Promise<number> {
    try {
      return await write();
    } catch (error) {
      if (!isQuotaExceeded(error)) throw error;
    }
    try {
      await this.evictCache();
      return await write();
    } catch (error) {
      if (isQuotaExceeded(error)) throw new StorageFullError();
      throw error;
    }
  }

  /** O(n + k) for n cached rows and k queued ops. */
  private async evictCache(): Promise<void> {
    const db = this.source.current();
    await db.transaction('rw', db.tasks, db.outbox, async () => {
      const withOps = new Set<string>(
        (await db.outbox.orderBy('entityKey').uniqueKeys()).map(String),
      );
      const evictable = await db.tasks
        .where('assignedToMe')
        .equals(0)
        .filter((row) => !withOps.has(row.key))
        .primaryKeys();
      await db.tasks.bulkDelete(evictable);
    });
  }
}
