import { WebLocksSyncLock } from './sync-lock';

interface Request {
  name: string;
  signal?: AbortSignal;
  callback: () => Promise<void>;
  resolve: () => void;
  reject: (reason: unknown) => void;
}

/** Minimal navigator.locks: one holder per name, the rest queue, abort cancels a queued request. */
class FakeLockManager {
  private readonly queues = new Map<string, Request[]>();
  private readonly holders = new Set<string>();

  request(
    name: string,
    options: { signal?: AbortSignal },
    callback: () => Promise<void>,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const request: Request = { name, signal: options.signal, callback, resolve, reject };
      options.signal?.addEventListener('abort', () => {
        const queue = this.queues.get(name) ?? [];
        const index = queue.indexOf(request);
        if (index < 0) return; // already granted: abort has no effect, like the real API
        queue.splice(index, 1);
        reject(new DOMException('aborted', 'AbortError'));
      });
      this.queues.set(name, [...(this.queues.get(name) ?? []), request]);
      this.pump(name);
    });
  }

  private pump(name: string): void {
    const next = this.queues.get(name)?.[0];
    if (!next || this.holders.has(name)) return;
    this.queues.get(name)?.shift();
    this.holders.add(name);
    void next.callback().then(() => {
      this.holders.delete(name);
      next.resolve();
      this.pump(name);
    });
  }
}

describe('WebLocksSyncLock', () => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'locks');

  function setLocks(value: unknown): void {
    Object.defineProperty(navigator, 'locks', { value, configurable: true });
  }

  beforeEach(() => setLocks(new FakeLockManager()));
  afterEach(() => {
    if (original) Object.defineProperty(navigator, 'locks', original);
    else delete (navigator as unknown as Record<string, unknown>)['locks'];
    vi.restoreAllMocks();
  });

  /** Lets the fake's promise callbacks run. */
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it('grants the lock when nobody holds it', async () => {
    const onAcquired = vi.fn();
    new WebLocksSyncLock().acquire('l', onAcquired);
    await flush();
    expect(onAcquired).toHaveBeenCalledTimes(1);
  });

  it('queues a second requester until the holder releases', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const releaseFirst = new WebLocksSyncLock().acquire('l', first);
    new WebLocksSyncLock().acquire('l', second);
    await flush();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();

    releaseFirst();
    await flush();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('different names do not block each other', async () => {
    const other = vi.fn();
    new WebLocksSyncLock().acquire('a', vi.fn());
    new WebLocksSyncLock().acquire('b', other);
    await flush();
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('releasing a pending request cancels it: it is never granted, even after the holder leaves', async () => {
    const pending = vi.fn();
    const third = vi.fn();
    const releaseHolder = new WebLocksSyncLock().acquire('l', vi.fn());
    const releasePending = new WebLocksSyncLock().acquire('l', pending);
    new WebLocksSyncLock().acquire('l', third);
    await flush();

    releasePending();
    releaseHolder();
    await flush();

    expect(pending).not.toHaveBeenCalled();
    expect(third).toHaveBeenCalledTimes(1);
  });

  it('release is idempotent', async () => {
    const next = vi.fn();
    const release = new WebLocksSyncLock().acquire('l', vi.fn());
    new WebLocksSyncLock().acquire('l', next);
    await flush();

    release();
    release();
    await flush();

    expect(next).toHaveBeenCalledTimes(1);
  });

  it('never calls onLost', async () => {
    const onLost = vi.fn();
    const release = new WebLocksSyncLock().acquire('l', vi.fn(), onLost);
    await flush();
    release();
    await flush();
    expect(onLost).not.toHaveBeenCalled();
  });

  it('without navigator.locks: warns once and grants immediately (degraded)', () => {
    setLocks(undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const onAcquired = vi.fn();

    const release = new WebLocksSyncLock().acquire('l', onAcquired);

    expect(onAcquired).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(() => release()).not.toThrow();
  });
});
