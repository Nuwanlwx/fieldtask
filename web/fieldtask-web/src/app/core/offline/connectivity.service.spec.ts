import { TestBed } from '@angular/core/testing';
import { ConnectivityService } from './connectivity.service';

function setNavigatorOnline(value: boolean): void {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(value);
}

describe('ConnectivityService', () => {
  afterEach(() => vi.restoreAllMocks());

  it('starts from navigator.onLine (online)', () => {
    setNavigatorOnline(true);
    expect(TestBed.inject(ConnectivityService).online()).toBe(true);
  });

  it('starts from navigator.onLine (offline)', () => {
    setNavigatorOnline(false);
    expect(TestBed.inject(ConnectivityService).online()).toBe(false);
  });

  it('follows the window offline and online events (US-11.2)', () => {
    setNavigatorOnline(true);
    const service = TestBed.inject(ConnectivityService);
    const seen: boolean[] = [];
    service.online$.subscribe((v) => seen.push(v));

    window.dispatchEvent(new Event('offline'));
    expect(service.online()).toBe(false);
    window.dispatchEvent(new Event('online'));
    expect(service.online()).toBe(true);
    expect(seen).toEqual([true, false, true]);
  });

  it('reportNetworkFailure goes offline and reportSuccess goes online again', () => {
    setNavigatorOnline(true);
    const service = TestBed.inject(ConnectivityService);

    service.reportNetworkFailure();
    expect(service.online()).toBe(false);
    service.reportSuccess();
    expect(service.online()).toBe(true);
  });

  it('does not emit when the value is unchanged', () => {
    setNavigatorOnline(true);
    const service = TestBed.inject(ConnectivityService);
    const seen: boolean[] = [];
    service.online$.subscribe((v) => seen.push(v));

    service.reportSuccess();
    window.dispatchEvent(new Event('online'));
    expect(seen).toEqual([true]);
  });

  it('stops listening to window events when destroyed', () => {
    setNavigatorOnline(true);
    const service = TestBed.inject(ConnectivityService);
    TestBed.resetTestingModule();

    window.dispatchEvent(new Event('offline'));
    expect(service.online()).toBe(true);
  });
});
