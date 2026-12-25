import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import Dexie from 'dexie';
import { AuthService } from '../auth/auth.service';
import { OFFLINE_DB_REGISTRY_KEY, OfflineDbManager } from './db/offline-db-manager';
import { OfflineSessionCoordinator } from './offline-session.coordinator';
import { OFFLINE_ENABLED } from './offline.config';
import { SyncService } from './sync.service';

const USER_ID = 41;
const DB_NAME = `fieldtask-${USER_ID}`;
const SESSION = { token: 't', username: 'u', role: 'Technician', userId: USER_ID, technicianId: 1 };

async function setup() {
  localStorage.clear();
  localStorage.setItem('fieldtask.auth', JSON.stringify(SESSION));
  const sync = { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) };
  TestBed.configureTestingModule({
    providers: [
      provideHttpClient(),
      provideRouter([]),
      { provide: OFFLINE_ENABLED, useValue: true },
      { provide: SyncService, useValue: sync },
    ],
  });
  const auth = TestBed.inject(AuthService);
  const coordinator = TestBed.inject(OfflineSessionCoordinator);
  TestBed.tick();
  await coordinator.whenIdle();
  return { auth, coordinator, sync, manager: TestBed.inject(OfflineDbManager) };
}

const registry = () => JSON.parse(localStorage.getItem(OFFLINE_DB_REGISTRY_KEY) ?? '{}');

describe('logout against a real (fake-indexeddb) database', () => {
  afterEach(async () => {
    TestBed.inject(OfflineDbManager).close();
    await Dexie.delete(DB_NAME);
    localStorage.clear();
  });

  it('logout() deletes the database and its registry entry and clears the session', async () => {
    const { auth, coordinator, manager } = await setup();
    expect(await Dexie.exists(DB_NAME)).toBe(true);
    expect(registry()[USER_ID]).toBeDefined();

    await coordinator.logout();
    TestBed.tick();
    await coordinator.whenIdle();

    expect(await Dexie.exists(DB_NAME)).toBe(false);
    expect(registry()[USER_ID]).toBeUndefined();
    expect(auth.isLoggedIn()).toBe(false);
    expect(() => manager.current()).toThrow();
  });

  it('expireSession() keeps the database and registry entry (design 3.12)', async () => {
    const { auth, coordinator, sync } = await setup();
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    auth.expireSession();
    TestBed.tick();
    await coordinator.whenIdle();

    expect(sync.stop).toHaveBeenCalledTimes(1);
    expect(await Dexie.exists(DB_NAME)).toBe(true);
    expect(registry()[USER_ID]).toBeDefined();
  });
});
