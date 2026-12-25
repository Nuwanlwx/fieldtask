import { TestBed } from '@angular/core/testing';
import { environment } from '../../../environments/environment';
import { OFFLINE_ENABLED, STALE_DB_PURGE_DAYS } from './offline.config';

describe('offline.config tokens', () => {
  it('default from environment.offline', () => {
    expect(TestBed.inject(OFFLINE_ENABLED)).toBe(environment.offline.enabled);
    expect(TestBed.inject(STALE_DB_PURGE_DAYS)).toBe(7);
  });

  it('can be overridden', () => {
    TestBed.configureTestingModule({
      providers: [
        { provide: OFFLINE_ENABLED, useValue: false },
        { provide: STALE_DB_PURGE_DAYS, useValue: 1 },
      ],
    });
    expect(TestBed.inject(OFFLINE_ENABLED)).toBe(false);
    expect(TestBed.inject(STALE_DB_PURGE_DAYS)).toBe(1);
  });
});
