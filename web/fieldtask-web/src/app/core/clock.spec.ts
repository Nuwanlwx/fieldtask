import { TestBed } from '@angular/core/testing';
import { CLOCK, ID_GENERATOR, RANDOM } from './clock';

describe('clock tokens', () => {
  it('CLOCK returns current epoch ms', () => {
    const before = Date.now();
    const now = TestBed.inject(CLOCK).now();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });

  it('ID_GENERATOR returns distinct UUIDs', () => {
    const gen = TestBed.inject(ID_GENERATOR);
    const a = gen();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(gen()).not.toBe(a);
  });

  it('RANDOM returns a number in [0, 1)', () => {
    const r = TestBed.inject(RANDOM)();
    expect(r).toBeGreaterThanOrEqual(0);
    expect(r).toBeLessThan(1);
  });
});
