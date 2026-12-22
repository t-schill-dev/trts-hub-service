import { describe, expect, it } from 'vitest';
import { ROUTE_ALIASES, legacyPathFor } from '../src/routeAliases';
import { setup } from './helpers';

describe('renamed routes', () => {
  it('maps a new path with its parameters to the old path', () => {
    expect(legacyPathFor('GET', '/api/admin/organizations/org-1/actions')).toBe('/api/admin/clients/org-1/actions');
    expect(legacyPathFor('POST', '/api/admin/tasks/t-9/done')).toBe('/api/admin/crm/tasks/t-9/done');
  });

  it('leaves old paths, other methods and unknown paths alone', () => {
    expect(legacyPathFor('GET', '/api/admin/clients/org-1/actions')).toBeNull();
    expect(legacyPathFor('DELETE', '/api/admin/organizations/org-1/actions')).toBeNull();
    expect(legacyPathFor('GET', '/api/admin/unknown')).toBeNull();
  });

  it('keeps the held organization reads out of the table (shared paths with two handlers)', () => {
    const gets = ROUTE_ALIASES.filter(([m]) => m === 'GET').map(([, to]) => to);
    expect(gets).not.toContain('/api/admin/organizations');
    expect(gets).not.toContain('/api/admin/organizations/:id');
    expect(ROUTE_ALIASES.some(([m, to]) => m === 'POST' && to === '/api/admin/organizations')).toBe(false);
  });

  it('serves every new path exactly as its old path (same status, unauthenticated)', async () => {
    const ctx = setup();
    for (const [method, to, from] of ROUTE_ALIASES) {
      const oldPath = from.replace(/:[A-Za-z]+/g, 'x1');
      const newPath = to.replace(/:[A-Za-z]+/g, 'x1');
      const init = { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : '{}' };
      const a = await ctx.call(oldPath, init);
      const b = await ctx.call(newPath, init);
      expect([method, newPath, b.status]).toEqual([method, newPath, a.status]);
    }
  });
});
