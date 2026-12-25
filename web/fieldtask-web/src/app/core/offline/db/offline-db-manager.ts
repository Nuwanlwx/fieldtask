import { Injectable, inject } from '@angular/core';
import Dexie from 'dexie';
import { CLOCK } from '../../clock';
import { STALE_DB_PURGE_DAYS } from '../offline.config';
import { FieldTaskOfflineDb, offlineDbName, type OfflineDbSource } from './offline-db';

export const OFFLINE_DB_REGISTRY_KEY = 'fieldtask.offline.dbs';
const DAY_MS = 24 * 60 * 60 * 1000;

/** Owns the single open per-user database and the localStorage registry (ids and timestamps only). */
@Injectable({ providedIn: 'root' })
export class OfflineDbManager implements OfflineDbSource {
  private readonly clock = inject(CLOCK);
  private readonly purgeDays = inject(STALE_DB_PURGE_DAYS);
  private db: FieldTaskOfflineDb | null = null;

  current(): FieldTaskOfflineDb {
    if (!this.db) throw new Error('Offline database is not open');
    return this.db;
  }

  /** Opens fieldtask-<userId> (closing any other user's connection) and marks it as used now. */
  async open(userId: number): Promise<FieldTaskOfflineDb> {
    if (this.db?.userId === userId && this.db.isOpen()) {
      this.touch(userId);
      return this.db;
    }
    this.close();
    const db = new FieldTaskOfflineDb(userId);
    await db.openForOwner();
    this.db = db;
    this.touch(userId);
    return db;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  /** Logout / purge: closes our connection if it is that user's, deletes the database and its registry entry. */
  async deleteFor(userId: number): Promise<void> {
    if (this.db?.userId === userId) this.close();
    await Dexie.delete(offlineDbName(userId));
    const registry = this.readRegistry();
    delete registry[userId];
    this.writeRegistry(registry);
  }

  /**
   * Q12 option A: delete OTHER users' databases not used for more than N days (STALE_DB_PURGE_DAYS).
   * Exactly N days old is kept. Never opens another user's database. A failed deletion keeps its
   * registry entry so the next start retries. Time O(r) over r registry entries plus the deletes.
   */
  async purgeStale(currentUserId: number): Promise<void> {
    const cutoff = this.clock.now() - this.purgeDays * DAY_MS;
    const registry = this.readRegistry();
    for (const [id, lastUsedAt] of Object.entries(registry)) {
      if (Number(id) === currentUserId || lastUsedAt >= cutoff) continue;
      try {
        await this.deleteFor(Number(id));
      } catch {
        // keep the entry; retry on the next start
      }
    }
  }

  private touch(userId: number): void {
    const registry = this.readRegistry();
    registry[userId] = this.clock.now();
    this.writeRegistry(registry);
  }

  private readRegistry(): Record<string, number> {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(OFFLINE_DB_REGISTRY_KEY) ?? '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const clean: Record<string, number> = {};
      for (const [id, at] of Object.entries(parsed)) {
        if (/^\d+$/.test(id) && typeof at === 'number' && Number.isFinite(at)) clean[id] = at;
      }
      return clean;
    } catch {
      return {};
    }
  }

  private writeRegistry(registry: Record<string, number>): void {
    try {
      localStorage.setItem(OFFLINE_DB_REGISTRY_KEY, JSON.stringify(registry));
    } catch {
      // storage unavailable: the purge simply has less to work with
    }
  }
}
