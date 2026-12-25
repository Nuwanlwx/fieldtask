// B4 creates only the two types the Outbox needs. B5 extends this file with the handler
// contract, OFFLINE_OP_HANDLERS and provideOfflineOpHandler.
import type { EntityRef } from '../db/offline-db.models';

/** Maps a temporary (offline-created) entity to its server identity (slice 2). */
export interface IdMapping {
  from: EntityRef;
  to: EntityRef;
}

/** One "mine vs server" row for the conflict dialog; plain text, rendered escaped. */
export interface ConflictField {
  label: string;
  mine: string;
  server: string;
}
