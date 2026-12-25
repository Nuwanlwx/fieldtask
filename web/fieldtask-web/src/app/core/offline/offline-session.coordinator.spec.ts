import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthService } from '../auth/auth.service';
import { OfflineDbManager } from './db/offline-db-manager';
import { OfflineSessionCoordinator } from './offline-session.coordinator';
import { OFFLINE_ENABLED } from './offline.config';
import { SyncService } from './sync.service';

function setup(options: { enabled?: boolean; userId?: number | null } = {}) {
  const userId = signal<number | null>(options.userId ?? null);
  const calls: string[] = [];
  const sync = {
    start: vi.fn(async (id: number) => void calls.push(`start:${id}`)),
    stop: vi.fn(async () => void calls.push('stop')),
    resume: vi.fn(() => void calls.push('resume')),
  };
  const dbManager = {
    open: vi.fn(async (id: number) => void calls.push(`open:${id}`)),
    purgeStale: vi.fn(async (id: number) => void calls.push(`purge:${id}`)),
    deleteFor: vi.fn(async (id: number) => void calls.push(`delete:${id}`)),
    close: vi.fn(),
  };
  const auth = {
    userId,
    logout: vi.fn(() => {
      calls.push('auth.logout');
      userId.set(null);
    }),
  };
  TestBed.configureTestingModule({
    providers: [
      { provide: OFFLINE_ENABLED, useValue: options.enabled ?? true },
      { provide: AuthService, useValue: auth },
      { provide: SyncService, useValue: sync },
      { provide: OfflineDbManager, useValue: dbManager },
    ],
  });
  const coordinator = TestBed.inject(OfflineSessionCoordinator);
  const settle = async () => {
    TestBed.tick();
    await coordinator.whenIdle();
  };
  return { coordinator, userId, auth, sync, dbManager, calls, settle };
}

describe('OfflineSessionCoordinator', () => {
  afterEach(() => vi.restoreAllMocks());

  it('opens the user database, purges stale ones, then starts sync (US-6.1, Q12)', async () => {
    const t = setup({ userId: 5 });
    await t.settle();
    expect(t.calls).toEqual(['open:5', 'purge:5', 'start:5']);
  });

  it('does nothing while logged out', async () => {
    const t = setup({ userId: null });
    await t.settle();
    expect(t.calls).toEqual([]);
  });

  it('starts when a user logs in later', async () => {
    const t = setup({ userId: null });
    await t.settle();
    t.userId.set(8);
    await t.settle();
    expect(t.calls).toEqual(['open:8', 'purge:8', 'start:8']);
  });

  it('stops sync only when the session ends: no delete, no close', async () => {
    const t = setup({ userId: 5 });
    await t.settle();
    t.userId.set(null);
    await t.settle();
    expect(t.sync.stop).toHaveBeenCalledTimes(1);
    expect(t.dbManager.deleteFor).not.toHaveBeenCalled();
    expect(t.dbManager.close).not.toHaveBeenCalled();
  });

  it('the same user logging back in restarts and resumes (US-8.5)', async () => {
    const t = setup({ userId: 5 });
    await t.settle();
    t.userId.set(null);
    await t.settle();
    t.userId.set(5);
    await t.settle();
    expect(t.calls).toEqual([
      'open:5',
      'purge:5',
      'start:5',
      'stop',
      'open:5',
      'purge:5',
      'start:5',
      'resume',
    ]);
  });

  it('a different user logging in starts their own database and does not resume', async () => {
    const t = setup({ userId: 5 });
    await t.settle();
    t.userId.set(null);
    await t.settle();
    t.userId.set(6);
    await t.settle();
    expect(t.calls.slice(-3)).toEqual(['open:6', 'purge:6', 'start:6']);
    expect(t.sync.resume).not.toHaveBeenCalled();
    expect(t.dbManager.open).not.toHaveBeenCalledWith(7);
  });

  it('flag off: touches neither IndexedDB nor the engine (US-1.2)', async () => {
    const t = setup({ enabled: false, userId: 5 });
    await t.settle();
    t.userId.set(null);
    await t.settle();
    expect(t.calls).toEqual([]);
    expect(t.dbManager.open).not.toHaveBeenCalled();
    expect(t.dbManager.purgeStale).not.toHaveBeenCalled();
  });

  it('survives a failing database open: no sync start, no throw', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup({ userId: 5 });
    t.dbManager.open.mockRejectedValue(new Error('blocked'));
    await t.settle();
    expect(t.sync.start).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('survives the H1 stub: start/stop throwing is logged, not thrown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup({ userId: 5 });
    t.sync.start.mockImplementation(() => {
      throw new Error('Not implemented (H1)');
    });
    t.sync.stop.mockImplementation(() => {
      throw new Error('Not implemented (H1)');
    });
    await t.settle();
    t.userId.set(null);
    await t.settle();
    t.userId.set(5);
    await t.settle();
    expect(warn).toHaveBeenCalled();
    expect(t.sync.start).toHaveBeenCalledTimes(2);
  });

  it('a failing purge does not prevent the sync start', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup({ userId: 5 });
    t.dbManager.purgeStale.mockRejectedValue(new Error('x'));
    await t.settle();
    expect(t.sync.start).toHaveBeenCalledWith(5);
  });

  describe('logout() (B13)', () => {
    it('stops sync, deletes the user database, then clears the session, in that order', async () => {
      const t = setup({ userId: 5 });
      await t.settle();
      t.calls.length = 0;
      await t.coordinator.logout();
      await t.settle();
      expect(t.calls).toEqual(['stop', 'delete:5', 'auth.logout']);
    });

    it('the userId -> null reaction afterwards does not stop again or delete again', async () => {
      const t = setup({ userId: 5 });
      await t.settle();
      await t.coordinator.logout();
      await t.settle();
      expect(t.sync.stop).toHaveBeenCalledTimes(1);
      expect(t.dbManager.deleteFor).toHaveBeenCalledTimes(1);
    });

    it('completes while sync.stop throws (H1 stub) and while the delete fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const t = setup({ userId: 5 });
      t.sync.stop.mockImplementation(() => {
        throw new Error('Not implemented (H1)');
      });
      t.dbManager.deleteFor.mockRejectedValue(new Error('blocked'));
      await t.settle();
      await t.coordinator.logout();
      expect(t.auth.logout).toHaveBeenCalledTimes(1);
      expect(t.dbManager.deleteFor).toHaveBeenCalledWith(5);
      expect(warn).toHaveBeenCalled();
    });

    it('flag off: plain logout, no engine or database work', async () => {
      const t = setup({ enabled: false, userId: 5 });
      await t.settle();
      await t.coordinator.logout();
      expect(t.calls).toEqual(['auth.logout']);
      expect(t.dbManager.deleteFor).not.toHaveBeenCalled();
    });

    it('is queued behind a pending login open, so it cannot be undone by it', async () => {
      const t = setup({ userId: null });
      await t.settle();
      t.userId.set(7);
      TestBed.tick();
      await t.coordinator.logout();
      expect(t.calls).toEqual(['open:7', 'purge:7', 'start:7', 'stop', 'delete:7', 'auth.logout']);
    });
  });
});
