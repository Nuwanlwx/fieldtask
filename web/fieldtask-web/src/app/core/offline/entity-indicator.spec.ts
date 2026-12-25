import { indicatorsByEntity, strongestIndicator } from './entity-indicator';

describe('entity-indicator', () => {
  it('returns null for no states', () => {
    expect(strongestIndicator([])).toBeNull();
  });

  it('single states are returned as is', () => {
    expect(strongestIndicator(['pending'])).toBe('pending');
    expect(strongestIndicator(['failed'])).toBe('failed');
    expect(strongestIndicator(['conflict'])).toBe('conflict');
  });

  it('conflict beats failed beats pending, whatever the order (US-10.2)', () => {
    expect(strongestIndicator(['pending', 'failed'])).toBe('failed');
    expect(strongestIndicator(['failed', 'pending'])).toBe('failed');
    expect(strongestIndicator(['pending', 'failed', 'conflict'])).toBe('conflict');
    expect(strongestIndicator(['conflict', 'pending', 'failed'])).toBe('conflict');
    expect(strongestIndicator(['failed', 'conflict'])).toBe('conflict');
  });

  it('indicatorsByEntity folds ops per entity with the same precedence', () => {
    expect(
      indicatorsByEntity([
        { entityKey: 'server:1', status: 'pending' },
        { entityKey: 'server:1', status: 'conflict' },
        { entityKey: 'server:1', status: 'pending' },
        { entityKey: 'server:2', status: 'failed' },
        { entityKey: 'server:3', status: 'pending' },
        { entityKey: 'server:2', status: 'pending' },
      ]),
    ).toEqual({ 'server:1': 'conflict', 'server:2': 'failed', 'server:3': 'pending' });
  });

  it('indicatorsByEntity of nothing is empty', () => {
    expect(indicatorsByEntity([])).toEqual({});
  });
});
