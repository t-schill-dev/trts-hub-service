import { describe, expect, it } from 'vitest';
import { ROUTE_ALIASES, canonicalPathFor } from '../src/routeAliases';
import { setup } from './helpers';

const concrete = (p: string) => p.replace(/:[A-Za-z]+/g, 'x1');

describe('renamed routes', () => {
  it('maps an old path with its parameters to the current path', () => {
    expect(canonicalPathFor('GET', '/api/admin/clients/org-1/actions')).toBe('/api/admin/organizations/org-1/actions');
    expect(canonicalPathFor('POST', '/api/admin/crm/tasks/t-9/done')).toBe('/api/admin/tasks/t-9/done');
  });

  it('gives the Contact and Project read models their own paths', () => {
    expect(canonicalPathFor('GET', '/api/admin/crm/contacts')).toBe('/api/admin/organizations');
    expect(canonicalPathFor('GET', '/api/admin/crm/contacts/org-1')).toBe('/api/admin/organizations/org-1');
    expect(canonicalPathFor('GET', '/api/admin/clients/org-1')).toBe('/api/admin/organizations/org-1/project');
    expect(canonicalPathFor('GET', '/api/admin/clients')).toBe('/api/admin/projects');
  });

  it('gives the people and notes writes their own paths', () => {
    expect(canonicalPathFor('POST', '/api/admin/crm/contacts/org-1/people')).toBe('/api/admin/organizations/org-1/people');
    expect(canonicalPathFor('POST', '/api/admin/clients/org-1/people')).toBe('/api/admin/organizations/org-1/project/people');
    expect(canonicalPathFor('POST', '/api/admin/crm/contacts/org-1/notes')).toBe('/api/admin/organizations/org-1/notes');
    expect(canonicalPathFor('POST', '/api/admin/clients/org-1/notes')).toBe('/api/admin/organizations/org-1/project/notes');
  });

  it('leaves current paths, other methods and unknown paths alone', () => {
    expect(canonicalPathFor('GET', '/api/admin/organizations/org-1')).toBeNull();
    expect(canonicalPathFor('DELETE', '/api/admin/clients/org-1/actions')).toBeNull();
    expect(canonicalPathFor('GET', '/api/admin/unknown')).toBeNull();
  });

  it('never redirects a current path again (no loops)', () => {
    for (const [method, , to] of ROUTE_ALIASES) {
      expect(canonicalPathFor(method, concrete(to))).toBeNull();
    }
  });

  it('has one entry per method and old path', () => {
    const keys = ROUTE_ALIASES.map(([m, from]) => `${m} ${from}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('serves every old path exactly as its current path (same status, unauthenticated)', async () => {
    const ctx = setup();
    for (const [method, from, to] of ROUTE_ALIASES) {
      const init = { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : '{}' };
      const a = await ctx.call(concrete(from), init);
      const b = await ctx.call(concrete(to), init);
      expect([method, to, b.status]).toEqual([method, to, a.status]);
    }
  });
});
