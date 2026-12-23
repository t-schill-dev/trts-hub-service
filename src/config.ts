// Everything that changes between deployments is read here and nowhere else.
//
// Two sources:
// - config/site.json: business details, the same in every environment
//   (brand, contact person and email).
// - Worker variables, one block per environment in wrangler.jsonc:
//     local  wrangler dev on your computer (.dev.vars overrides the top level)
//     dev    pull request previews ("previews" block)
//     uat    the uat branch ("env.uat", deployed with --env uat)
//     prod   the main branch ("env.prod", deployed with --env prod)
//   Secrets (SUPABASE_SERVICE_KEY, RESEND_API_KEY) are never in a file.
//
// A missing or malformed value fails the request with a log line naming it,
// instead of sending an email with a wrong link.

import type { Bindings } from './env';
import { EMAIL_PATTERN } from './contract';
import siteFile from '../config/site.json';

export const ENVIRONMENTS = ['local', 'dev', 'uat', 'prod'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

/** Business details from config/site.json. */
export interface SiteInfo {
  brandName: string;
  ownerName: string;
  ownerTitle: string;
  contactEmail: string;
  /** Where problem reports from clients go (an alias). Falls back to contactEmail. */
  supportEmail?: string;
}

export interface PortalConfig extends SiteInfo {
  environment: Environment;
  supabaseUrl: string;
  /** Address clients use (portal.), used in client emails. No trailing slash. */
  portalUrl: string;
  /** Address staff use (hub.), used in staff emails. No trailing slash. */
  hubUrl: string;
  /** "Name <address>" on the domain verified in Resend. */
  mailFrom: string;
}

export class ConfigError extends Error {
  constructor(public readonly variable: string) {
    super(`missing or invalid setting ${variable}`);
    this.name = 'ConfigError';
  }
}

function required(env: Bindings, name: keyof Bindings): string {
  const v = env[name];
  if (typeof v !== 'string' || !v.trim()) throw new ConfigError(name);
  return v.trim();
}

function httpsUrl(env: Bindings, name: keyof Bindings, allowHttp: boolean): string {
  const v = required(env, name);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(name);
  }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) throw new ConfigError(name);
  return v.replace(/\/+$/, '');
}

export function checkSite(s: unknown): SiteInfo {
  const o = (s ?? {}) as Record<string, unknown>;
  for (const k of ['brandName', 'ownerName', 'ownerTitle'] as const) {
    if (typeof o[k] !== 'string' || !(o[k] as string).trim()) throw new ConfigError(`site.json ${k}`);
  }
  // The internal address is built from the mailbox name and the mail domain, so the full address is never written in the repo.
  const contactEmail =
    typeof o.contactEmail === 'string'
      ? o.contactEmail
      : typeof o.contactMailbox === 'string' && typeof o.mailDomain === 'string'
        ? `${o.contactMailbox.trim()}@${o.mailDomain.trim()}`
        : '';
  if (!EMAIL_PATTERN.test(contactEmail.trim())) {
    throw new ConfigError('site.json contactEmail');
  }
  if (o.supportEmail !== undefined && (typeof o.supportEmail !== 'string' || !EMAIL_PATTERN.test(o.supportEmail.trim()))) {
    throw new ConfigError('site.json supportEmail');
  }
  return {
    ...(typeof o.supportEmail === 'string' ? { supportEmail: o.supportEmail.trim().toLowerCase() } : {}),
    brandName: (o.brandName as string).trim(),
    ownerName: (o.ownerName as string).trim(),
    ownerTitle: (o.ownerTitle as string).trim(),
    contactEmail: contactEmail.trim().toLowerCase(),
  };
}

const cache = new WeakMap<object, PortalConfig>();

export function loadConfig(env: Bindings, site: unknown = siteFile): PortalConfig {
  const hit = cache.get(env);
  if (hit && site === siteFile) return hit;
  const environment = required(env, 'ENVIRONMENT') as Environment;
  if (!ENVIRONMENTS.includes(environment)) throw new ConfigError('ENVIRONMENT');
  const local = environment === 'local';
  const cfg: PortalConfig = {
    environment,
    supabaseUrl: httpsUrl(env, 'SUPABASE_URL', local),
    portalUrl: httpsUrl(env, 'PORTAL_URL', local),
    hubUrl: httpsUrl(env, 'HUB_URL', local),
    mailFrom: required(env, 'MAIL_FROM'),
    ...checkSite(site),
  };
  const alias = env.MAIL_ALIAS_OVERRIDE?.trim().toLowerCase();
  if (alias) {
    if (environment === 'prod' || !EMAIL_PATTERN.test(alias)) throw new ConfigError('MAIL_ALIAS_OVERRIDE');
    cfg.contactEmail = alias;
    cfg.supportEmail = alias;
  }
  if (site === siteFile) cache.set(env, cfg);
  return cfg;
}
