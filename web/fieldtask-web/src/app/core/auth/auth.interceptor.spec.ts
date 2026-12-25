import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { correlationIdInterceptor } from '../correlation-id.interceptor';
import { NotificationService } from '../notifications/notification.service';
import { syncRequestContext } from '../offline/sync-http-context';
import { authInterceptor } from './auth.interceptor';
import { AuthService } from './auth.service';

describe('authInterceptor', () => {
  let http: HttpClient;
  let ctrl: HttpTestingController;
  const auth = {
    getToken: vi.fn(() => 'tok' as string | null),
    expireSession: vi.fn(),
    logout: vi.fn(),
  };
  const notifications = { show: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    auth.getToken.mockReturnValue('tok');
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([correlationIdInterceptor, authInterceptor])),
        provideHttpClientTesting(),
        { provide: AuthService, useValue: auth },
        { provide: NotificationService, useValue: notifications },
      ],
    });
    http = TestBed.inject(HttpClient);
    ctrl = TestBed.inject(HttpTestingController);
  });

  afterEach(() => ctrl.verify());

  function fail(status: number, context?: ReturnType<typeof syncRequestContext>) {
    const error = vi.fn();
    http.get('/x', context ? { context } : {}).subscribe({ error });
    ctrl.expectOne('/x').flush(null, { status, statusText: 'err' });
    return error;
  }

  it('attaches the bearer token and keeps the correlation id header', () => {
    http.get('/x', { context: syncRequestContext() }).subscribe();
    const req = ctrl.expectOne('/x');
    expect(req.request.headers.get('Authorization')).toBe('Bearer tok');
    expect(req.request.headers.get('X-Correlation-Id')).toBeTruthy();
    req.flush({});
  });

  it('sends no Authorization header without a token', () => {
    auth.getToken.mockReturnValue(null);
    http.get('/x').subscribe();
    const req = ctrl.expectOne('/x');
    expect(req.request.headers.has('Authorization')).toBe(false);
    req.flush({});
  });

  it('ordinary 401 expires the session (not logout) and rethrows', () => {
    const error = fail(401);
    expect(auth.expireSession).toHaveBeenCalledOnce();
    expect(auth.logout).not.toHaveBeenCalled();
    expect(error.mock.calls[0][0].status).toBe(401);
  });

  it('ordinary 403 shows the permission toast and rethrows', () => {
    const error = fail(403);
    expect(notifications.show).toHaveBeenCalledOnce();
    expect(error.mock.calls[0][0].status).toBe(403);
  });

  it('sync 401 leaves the session alone and rethrows', () => {
    const error = fail(401, syncRequestContext());
    expect(auth.expireSession).not.toHaveBeenCalled();
    expect(auth.logout).not.toHaveBeenCalled();
    expect(error.mock.calls[0][0].status).toBe(401);
  });

  it('sync 403 shows no toast and rethrows', () => {
    const error = fail(403, syncRequestContext());
    expect(notifications.show).not.toHaveBeenCalled();
    expect(error.mock.calls[0][0].status).toBe(403);
  });
});
