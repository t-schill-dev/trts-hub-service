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

  it('gives the Contact and Project read models their own paths', () => {
    expect(legacyPathFor('GET', '/api/admin/organizations')).toBe('/api/admin/crm/contacts');
    expect(legacyPathFor('GET', '/api/admin/organizations/org-1')).toBe('/api/admin/crm/contacts/org-1');
    expect(legacyPathFor('GET', '/api/admin/organizations/org-1/project')).toBe('/api/admin/clients/org-1');
    expect(legacyPathFor('GET', '/api/admin/projects')).toBe('/api/admin/clients');
  });

  it('keeps a literal path ahead of the :id route it could match', () => {
    expect(legacyPathFor('GET', '/api/admin/organizations/imports')).toBe('/api/admin/crm/imports');
    expect(legacyPathFor('POST', '/api/admin/organizations/imports')).toBe('/api/admin/crm/imports');
  });

  it('gives the two people and notes writes their own paths', () => {
    expect(legacyPathFor('POST', '/api/admin/organizations/org-1/people')).toBe('/api/admin/crm/contacts/org-1/people');
    expect(legacyPathFor('POST', '/api/admin/organizations/org-1/project/people')).toBe('/api/admin/clients/org-1/people');
    expect(legacyPathFor('POST', '/api/admin/organizations/org-1/notes')).toBe('/api/admin/crm/contacts/org-1/notes');
    expect(legacyPathFor('POST', '/api/admin/organizations/org-1/project/notes')).toBe('/api/admin/clients/org-1/notes');
  });

  it('has no two new paths for one method and handler pair', () => {
    const keys = ROUTE_ALIASES.map(([m, to]) => `${m} ${to}`);
    expect(new Set(keys).size).toBe(keys.length);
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
