import { PlaceholderSyncLock } from './placeholder-sync-lock';

describe('PlaceholderSyncLock', () => {
  it('grants immediately and returns a callable release', () => {
    const onAcquired = vi.fn();
    const release = new PlaceholderSyncLock().acquire('fieldtask-sync-1', onAcquired);
    expect(onAcquired).toHaveBeenCalledTimes(1);
    expect(() => {
      release();
      release();
    }).not.toThrow();
  });
});
