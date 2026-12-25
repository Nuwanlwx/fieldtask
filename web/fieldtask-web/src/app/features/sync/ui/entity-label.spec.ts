import { entityLabel } from './entity-label';

describe('entityLabel', () => {
  it('labels a server task', () => {
    expect(entityLabel('server:12')).toBe('Task #12');
  });

  it('labels anything else generically', () => {
    expect(entityLabel('temp:abc')).toBe('Item not yet synced');
  });
});
