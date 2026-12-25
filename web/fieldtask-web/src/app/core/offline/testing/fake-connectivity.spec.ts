import { FakeConnectivity } from './fake-connectivity';

describe('FakeConnectivity', () => {
  it('starts online and toggles signal and stream', () => {
    const connectivity = new FakeConnectivity();
    const seen: boolean[] = [];
    connectivity.online$.subscribe((v) => seen.push(v));

    connectivity.goOffline();
    connectivity.goOnline();

    expect(connectivity.online()).toBe(true);
    expect(seen).toEqual([true, false, true]);
  });

  it('maps engine reports to offline/online and counts them', () => {
    const connectivity = new FakeConnectivity();

    connectivity.reportNetworkFailure();
    expect(connectivity.online()).toBe(false);
    connectivity.reportSuccess();

    expect(connectivity.online()).toBe(true);
    expect(connectivity.networkFailureReports).toBe(1);
    expect(connectivity.successReports).toBe(1);
  });
});
