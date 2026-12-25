import { InjectionToken } from '@angular/core';

// Injectable sources of time, ids and randomness so tests stay deterministic.
export interface Clock {
  now(): number;
}

export const CLOCK = new InjectionToken<Clock>('CLOCK', {
  providedIn: 'root',
  factory: () => ({ now: () => Date.now() }),
});

export const ID_GENERATOR = new InjectionToken<() => string>('ID_GENERATOR', {
  providedIn: 'root',
  factory: () => () => crypto.randomUUID(),
});

export const RANDOM = new InjectionToken<() => number>('RANDOM', {
  providedIn: 'root',
  factory: () => () => Math.random(),
});
