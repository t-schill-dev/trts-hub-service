import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { checkSite, ConfigError, ENVIRONMENTS, loadConfig } from '../src/config';
import siteFile from '../config/site.json';
// @ts-expect-error plain JS helper shared with the keep-awake workflow
import { parseJsonc, wranglerConfig, wranglerVars } from '../scripts/wrangler-var.mjs';
import { testEnv, testSite } from './helpers';
import { AUTH_REQUESTS_PER_MINUTE, LEADS_PER_MINUTE } from '../src/policy';

const wrangler = new URL('../wrangler.jsonc', import.meta.url);
// Production's Supabase key is a Worker secret, never in this public file (see wrangler.jsonc).
const SECRET_IN_PROD = ['SUPABASE_ANON_KEY'];
const varsFor = (env: string) => (env === 'prod' ? ENV_VARS.filter((n) => !SECRET_IN_PROD.includes(n)) : env === 'uat' ? [...ENV_VARS, 'MAIL_ALIAS_OVERRIDE'] : ENV_VARS);
const ENV_VARS = ['ENVIRONMENT', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'PORTAL_URL', 'HUB_URL', 'TURNSTILE_SIGNIN_SITE_KEY', 'MAIL_FROM', 'R2_ACCOUNT_ID', 'R2_FILES_BUCKET'];

describe('config', () => {
  it('builds the internal address from the mailbox name and domain', () => {
    const site = checkSite({ brandName: 'B', ownerName: 'O', ownerTitle: 'T', contactMailbox: 'saige', mailDomain: 'studio.example' });
    expect(site.contactEmail).toBe('saige@studio.example');
  });

  it('reads and tidies the Worker variables and site details', () => {
    const cfg = loadConfig({ ...testEnv, PORTAL_URL: 'https://portal.example.test/' }, testSite);
    expect(cfg.portalUrl).toBe('https://portal.example.test');
    expect(cfg.hubUrl).toBe('https://hub.example.test');
    expect(cfg.contactEmail).toBe('saige@studio.example');
    expect(cfg.environment).toBe('local');
  });

  it('uses a QA alias for the support and internal addresses outside prod, and refuses it on prod', () => {
    const cfg = loadConfig({ ...testEnv, MAIL_ALIAS_OVERRIDE: 'QA@studio.example' }, testSite);
    expect(cfg.contactEmail).toBe('qa@studio.example');
    expect(cfg.supportEmail).toBe('qa@studio.example');
    expect(() => loadConfig({ ...testEnv, ENVIRONMENT: 'prod', MAIL_ALIAS_OVERRIDE: 'qa@studio.example' }, testSite)).toThrow(new ConfigError('MAIL_ALIAS_OVERRIDE'));
    expect(() => loadConfig({ ...testEnv, MAIL_ALIAS_OVERRIDE: 'nope' }, testSite)).toThrow(new ConfigError('MAIL_ALIAS_OVERRIDE'));
  });

  it('knows exactly four environments: local, dev, uat, prod', () => {
    expect(ENVIRONMENTS).toEqual(['local', 'dev', 'uat', 'prod']);
    expect(() => loadConfig({ ...testEnv, ENVIRONMENT: 'production' }, testSite)).toThrow(new ConfigError('ENVIRONMENT'));
  });

  it('refuses a missing value, naming it', () => {
    expect(() => loadConfig({ ...testEnv, MAIL_FROM: ' ' }, testSite)).toThrow(new ConfigError('MAIL_FROM'));
    expect(() => loadConfig(testEnv, { ...testSite, ownerName: '' })).toThrow(new ConfigError('site.json ownerName'));
    expect(() => loadConfig(testEnv, { ...testSite, contactEmail: 'not an email' })).toThrow(new ConfigError('site.json contactEmail'));
  });

  it('allows http addresses only on local', () => {
    expect(() => loadConfig({ ...testEnv, ENVIRONMENT: 'uat', PORTAL_URL: 'http://portal.example.test' }, testSite)).toThrow(ConfigError);
    expect(loadConfig({ ...testEnv, PORTAL_URL: 'http://localhost:5173' }, testSite).portalUrl).toBe('http://localhost:5173');
  });

  it.each([
    ['dev', 'top level'],
    ['uat', 'env.uat'],
    ['prod', 'env.prod'],
  ])('wrangler.jsonc: the %s block (%s) sets every variable, and names itself', (name) => {
    const vars = wranglerVars(name, wrangler);
    expect(Object.keys(vars).sort()).toEqual([...varsFor(name)].sort());
    const cfg = loadConfig({ ...vars, SUPABASE_SERVICE_KEY: 'x' });
    expect(cfg.environment).toBe(name);
    if (name === 'uat') expect(cfg.supportEmail).toBe(vars.MAIL_ALIAS_OVERRIDE);
    expect(cfg.portalUrl.startsWith('https://')).toBe(true);
    expect(cfg.hubUrl).toMatch(/^https:\/\/hub(-qa)?\./);
    expect(cfg.portalUrl).toMatch(/^https:\/\/portal(-qa)?\./);
  });

  it('wrangler.jsonc: production has its own Supabase project and no key in the file', () => {
    const uat = wranglerVars('uat', wrangler);
    const prod = wranglerVars('prod', wrangler);
    expect(prod.SUPABASE_URL).not.toBe(uat.SUPABASE_URL);
    expect(prod.SUPABASE_URL).toMatch(/^https:\/\/[a-z]{20}\.supabase\.co$/);
    expect(prod.R2_FILES_BUCKET).not.toBe(uat.R2_FILES_BUCKET);
    expect(prod.TURNSTILE_SIGNIN_SITE_KEY).not.toBe(uat.TURNSTILE_SIGNIN_SITE_KEY);
    expect(prod).not.toHaveProperty('SUPABASE_ANON_KEY');
    expect(readFileSync(wrangler, 'utf8')).not.toContain('57pp-'); // the production publishable key
  });

  it('wrangler.jsonc: previews are dev, and uat and prod each deploy their own Worker', () => {
    const cfg = wranglerConfig(wrangler);
    expect(Object.keys(cfg.previews.vars).sort()).toEqual([...ENV_VARS].sort());
    expect(cfg.previews.vars.ENVIRONMENT).toBe('dev');
    expect(Object.keys(cfg.env).sort()).toEqual(['prod', 'uat']);
    expect(cfg.env.uat.name).toBe(`${cfg.name}-uat`);
    expect(cfg.env.prod.name).toBe(`${cfg.name}-prod`);
  });

  it('parses comments without breaking // inside strings', () => {
    expect(parseJsonc('{ // c\n "a": "https://x/y", /* b */ "b": [1,], }')).toEqual({ a: 'https://x/y', b: [1] });
  });

  it('wrangler.jsonc: every block has the sign-in and lead rate limiters, at the policy numbers', () => {
    const cfg = wranglerConfig(wrangler);
    for (const block of [cfg, cfg.previews, cfg.env.uat, cfg.env.prod]) {
      expect(block.ratelimits).toEqual([
        { name: 'AUTH_RATE_LIMIT', namespace_id: '1001', simple: { limit: AUTH_REQUESTS_PER_MINUTE, period: 60 } },
        { name: 'LEAD_RATE_LIMIT', namespace_id: '1002', simple: { limit: LEADS_PER_MINUTE, period: 60 } },
      ]);
    }
  });
});
