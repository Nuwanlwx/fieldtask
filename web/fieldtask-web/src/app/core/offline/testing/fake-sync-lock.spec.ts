import { FakeSyncLock } from './fake-sync-lock';

describe('FakeSyncLock', () => {
  it('grants immediately by default and releases', () => {
    const lock = new FakeSyncLock();
    const onAcquired = vi.fn();

    const release = lock.acquire('sync', onAcquired);

    expect(onAcquired).toHaveBeenCalledTimes(1);
    expect(lock.held).toBe(true);
    release();
  });

  it('waits for grant() in manual mode', () => {
    const lock = new FakeSyncLock({ autoGrant: false });
    const onAcquired = vi.fn();
    lock.acquire('sync', onAcquired);
    expect(onAcquired).not.toHaveBeenCalled();

    lock.grant();

    expect(onAcquired).toHaveBeenCalledTimes(1);
    expect(lock.held).toBe(true);
  });

  it('revoke() calls onLost and stops being held', () => {
    const lock = new FakeSyncLock();
    const onLost = vi.fn();
    lock.acquire('sync', () => undefined, onLost);

    lock.revoke();

    expect(onLost).toHaveBeenCalledTimes(1);
    expect(lock.held).toBe(false);
  });

  it('two tabs: only one holds; the other takes over when the holder is revoked or released', () => {
    const tabA = new FakeSyncLock();
    const tabB = tabA.peer();
    const aAcquired = vi.fn();
    const bAcquired = vi.fn();

    tabA.acquire('sync', aAcquired);
    tabB.acquire('sync', bAcquired);
    expect(aAcquired).toHaveBeenCalledTimes(1);
    expect(bAcquired).not.toHaveBeenCalled();

    tabA.revoke();
    expect(bAcquired).toHaveBeenCalledTimes(1);
    expect(tabA.held).toBe(false);
    expect(tabB.held).toBe(true);
  });

  it('release hands the lock to the waiting tab and cancelling a pending request is harmless', () => {
    const tabA = new FakeSyncLock();
    const tabB = tabA.peer();
    const bAcquired = vi.fn();
    const releaseA = tabA.acquire('sync', () => undefined);
    const releaseB = tabB.acquire('sync', bAcquired);

    releaseA();
    expect(bAcquired).toHaveBeenCalledTimes(1);
    releaseB();
    releaseB();
    expect(tabB.held).toBe(false);
  });

  it('different names do not block each other', () => {
    const tabA = new FakeSyncLock();
    const tabB = tabA.peer();
    const bAcquired = vi.fn();
    tabA.acquire('sync-1', () => undefined);
    tabB.acquire('sync-2', bAcquired);
    expect(bAcquired).toHaveBeenCalledTimes(1);
  });
});
