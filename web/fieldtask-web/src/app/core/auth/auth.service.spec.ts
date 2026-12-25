import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { AuthService } from './auth.service';

const KEY = 'fieldtask.auth';

function setup(stored?: unknown) {
  localStorage.clear();
  if (stored !== undefined) {
    localStorage.setItem(KEY, typeof stored === 'string' ? stored : JSON.stringify(stored));
  }
  TestBed.configureTestingModule({
    providers: [provideHttpClient(), provideHttpClientTesting()],
  });
  const router = TestBed.inject(Router);
  const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
  return {
    auth: TestBed.inject(AuthService),
    http: TestBed.inject(HttpTestingController),
    navigate,
  };
}

describe('AuthService', () => {
  afterEach(() => localStorage.clear());

  it('login stores userId and technicianId', () => {
    const { auth, http } = setup();
    auth.login({ username: 'chidi', password: 'x' }).subscribe();
    http
      .expectOne((r) => r.url.endsWith('/auth/login'))
      .flush({
        token: 't',
        username: 'chidi',
        role: 'Technician',
        userId: 7,
        technicianId: 3,
      });

    expect(auth.userId()).toBe(7);
    expect(auth.technicianId()).toBe(3);
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({
      token: 't',
      username: 'chidi',
      role: 'Technician',
      userId: 7,
      technicianId: 3,
    });
  });

  it('restores a complete stored session', () => {
    const { auth } = setup({
      token: 't',
      username: 'a',
      role: 'Manager',
      userId: 1,
      technicianId: null,
    });
    expect(auth.isLoggedIn()).toBe(true);
    expect(auth.userId()).toBe(1);
    expect(auth.technicianId()).toBeNull();
  });

  it('treats a legacy session without userId as logged out and clears it', () => {
    const { auth } = setup({ token: 't', username: 'a', role: 'Manager' });
    expect(auth.isLoggedIn()).toBe(false);
    expect(auth.getToken()).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('treats corrupt storage as logged out', () => {
    const { auth } = setup('not json');
    expect(auth.isLoggedIn()).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('logout clears the session without navigating', () => {
    const { auth, navigate } = setup({
      token: 't',
      username: 'a',
      role: 'Manager',
      userId: 1,
      technicianId: null,
    });
    auth.logout();
    expect(auth.isLoggedIn()).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('expireSession clears the session and navigates to login', () => {
    const { auth, navigate } = setup({
      token: 't',
      username: 'a',
      role: 'Manager',
      userId: 1,
      technicianId: null,
    });
    auth.expireSession();
    expect(auth.isLoggedIn()).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(navigate).toHaveBeenCalledWith(['/login'], expect.anything());
  });
});
