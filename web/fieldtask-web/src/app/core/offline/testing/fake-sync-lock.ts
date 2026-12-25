import type { SyncLock } from '../sync-lock';

interface Waiter {
  tab: FakeSyncLock;
  onAcquired: () => void;
  onLost?: () => void;
  held: boolean;
}

/** Shared by the tabs of one simulated browser: at most one holder per lock name. */
class FakeLockBroker {
  readonly queues = new Map<string, Waiter[]>();

  pump(name: string): void {
    const queue = this.queues.get(name) ?? [];
    if (queue.some((w) => w.held)) return;
    const next = queue.find((w) => w.tab.grantable);
    if (!next) return;
    next.held = true;
    next.onAcquired();
  }
}

/**
 * Test double for SyncLock. By default a tab is granted the lock as soon as nobody holds it.
 * Use `new FakeSyncLock({ autoGrant: false })` plus `grant()` / `revoke()` for manual control,
 * and `peer()` to simulate a second tab that queues behind the first (US-7.4).
 */
export class FakeSyncLock implements SyncLock {
  /** Whether this tab may take the lock when it is free. */
  grantable: boolean;
  private readonly names = new Set<string>();

  constructor(
    options: { autoGrant?: boolean } = {},
    private readonly broker = new FakeLockBroker(),
  ) {
    this.grantable = options.autoGrant ?? true;
  }

  /** A second tab of the same browser: shares the lock state, starts without the lock. */
  peer(options: { autoGrant?: boolean } = {}): FakeSyncLock {
    return new FakeSyncLock(options, this.broker);
  }

  acquire(name: string, onAcquired: () => void, onLost?: () => void): () => void {
    const waiter: Waiter = { tab: this, onAcquired, onLost, held: false };
    const queue = this.broker.queues.get(name) ?? [];
    queue.push(waiter);
    this.broker.queues.set(name, queue);
    this.names.add(name);
    this.broker.pump(name);

    return () => {
      const current = this.broker.queues.get(name) ?? [];
      const index = current.indexOf(waiter);
      if (index < 0) return;
      current.splice(index, 1);
      // A released holder lets the next tab in line take over.
      if (waiter.held) this.broker.pump(name);
    };
  }

  /** True while this tab holds any lock. */
  get held(): boolean {
    return this.heldWaiters().length > 0;
  }

  /** Allow this tab to hold the lock (as soon as it is free). */
  grant(): void {
    this.grantable = true;
    for (const name of this.names) this.broker.pump(name);
  }

  /** Take the lock away from this tab (it stops being grantable); the next tab in line takes over. */
  revoke(): void {
    this.grantable = false;
    for (const waiter of this.heldWaiters()) {
      waiter.held = false;
      waiter.onLost?.();
    }
    for (const name of this.names) this.broker.pump(name);
  }

  private heldWaiters(): Waiter[] {
    return [...this.broker.queues.values()].flat().filter((w) => w.tab === this && w.held);
  }
}
