import { classify, nextRetryDelayMs, type SyncAction } from './sync.service';

// Pure functions of the sync engine (design 3.5). H1 target: every spec here must pass unedited.

describe('classify (US-8.1, 8.2, 8.4, 8.6, 8.7: HTTP status -> engine action)', () => {
  const table: [number, SyncAction][] = [
    // 2xx -> success, with both boundaries
    [200, 'success'],
    [201, 'success'],
    [204, 'success'],
    [299, 'success'],
    // just outside 2xx -> fail ("any other")
    [199, 'fail'],
    [300, 'fail'],
    [304, 'fail'],
    // transient -> retry
    [0, 'retry'],
    [408, 'retry'],
    [429, 'retry'],
    [500, 'retry'],
    [502, 'retry'],
    [503, 'retry'],
    [599, 'retry'],
    // 4xx next to the retry ones are permanent
    [499, 'fail'],
    [407, 'fail'],
    // session
    [401, 'pause'],
    // conflict
    [409, 'conflict'],
    // permanent
    [400, 'fail'],
    [403, 'fail'],
    [404, 'fail'],
    [422, 'fail'],
    [418, 'fail'],
    [600, 'fail'],
  ];

  it.each(table)('status %i -> %s', (status, action) => {
    expect(classify(status)).toBe(action);
  });
});

describe('nextRetryDelayMs (US-8.2, 8.3, Q6: exponential backoff, equal jitter, Retry-After)', () => {
  // A whole second so that an HTTP-date (second precision) is exact.
  const NOW = Date.UTC(2026, 11, 24, 8, 0, 0);
  const delay = (attempt: number, random: number, retryAfter: string | null = null) =>
    nextRetryDelayMs(attempt, retryAfter, NOW, () => random);
  const httpDate = (offsetMs: number) => new Date(NOW + offsetMs).toUTCString();

  describe('backoff: base = min(300000, 2000 * 2^(attempt-1)), delay = base/2 + random * base/2', () => {
    it.each([
      // attempt, random, expected
      [1, 0, 1_000],
      [1, 0.5, 1_500],
      [1, 1, 2_000],
      [2, 0, 2_000],
      [2, 0.5, 3_000],
      [2, 1, 4_000],
      [3, 0.5, 6_000],
      [4, 0.5, 12_000],
      [5, 0.5, 24_000],
      [6, 0.5, 48_000],
      [7, 0.5, 96_000],
      [8, 0, 128_000],
      [8, 1, 256_000],
    ])(
      'attempt %i with random %f -> %i ms (base doubles from 2 s)',
      (attempt, random, expected) => {
        expect(delay(attempt, random)).toBe(expected);
      },
    );

    it.each([
      [9, 0, 150_000],
      [9, 0.5, 225_000],
      [9, 1, 300_000],
      [20, 0.5, 225_000],
      [100, 1, 300_000],
      // 2^1999 overflows to Infinity: the cap must still hold
      [2_000, 1, 300_000],
    ])(
      'caps the base at 5 minutes: attempt %i, random %f -> %i ms',
      (attempt, random, expected) => {
        expect(delay(attempt, random)).toBe(expected);
      },
    );

    it('jitter never exceeds the base nor drops below half of it', () => {
      for (const attempt of [1, 2, 5, 9]) {
        const base = Math.min(300_000, 2_000 * 2 ** (attempt - 1));
        expect(delay(attempt, 0)).toBe(base / 2);
        expect(delay(attempt, 1)).toBe(base);
      }
    });

    it('does not depend on the clock when there is no Retry-After', () => {
      expect(nextRetryDelayMs(1, null, 0, () => 0.5)).toBe(1_500);
      expect(nextRetryDelayMs(1, null, NOW * 2, () => 0.5)).toBe(1_500);
    });
  });

  describe('Retry-After: the delay is max(backoff, retryAfterMs) (US-8.3)', () => {
    it('honours delay-seconds that are longer than the backoff', () => {
      expect(delay(1, 0.5, '30')).toBe(30_000);
      expect(delay(1, 0.5, '120')).toBe(120_000);
    });

    it('does not shorten the backoff when Retry-After is smaller', () => {
      expect(delay(1, 0.5, '1')).toBe(1_500);
      expect(delay(1, 0.5, '0')).toBe(1_500);
      expect(delay(3, 0.5, '5')).toBe(6_000);
    });

    it('honours an HTTP-date relative to now', () => {
      expect(delay(1, 0.5, httpDate(60_000))).toBe(60_000);
      expect(delay(3, 0.5, httpDate(90_000))).toBe(90_000);
    });

    it('ignores an HTTP-date that is not later than the backoff (past or soon)', () => {
      expect(delay(1, 0.5, httpDate(-60_000))).toBe(1_500);
      expect(delay(1, 0.5, httpDate(1_000))).toBe(1_500);
    });

    it('is not capped at 5 minutes: the server asked for it', () => {
      expect(delay(1, 0.5, '600')).toBe(600_000);
    });

    it.each([
      '',
      '   ',
      'soon',
      'abc123',
      '-5',
      'NaN',
      'Infinity',
      'Thu, 99 Foo 2026 08:00:00 GMT',
    ])('ignores an invalid Retry-After %j', (retryAfter) => {
      const result = delay(1, 0.5, retryAfter);
      expect(Number.isFinite(result)).toBe(true);
      expect(result).toBe(1_500);
    });

    it('treats a missing Retry-After (null) as no Retry-After', () => {
      expect(delay(1, 0.5, null)).toBe(1_500);
    });
  });
});
