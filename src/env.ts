export interface Bindings {
  /** local | dev | uat | prod (see src/config.ts). */
  ENVIRONMENT: string;
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  SUPABASE_SERVICE_KEY: string;
  /** Secret. Resend API key for welcome emails; invitations are refused without it. */
  RESEND_API_KEY?: string;
  /**
   * Secret. Shared secret Documenso sends in the X-Documenso-Secret header of
   * each webhook call (set it in Documenso's webhook settings too). Without it
   * the webhook refuses every call.
   */
  DOCUMENSO_WEBHOOK_SECRET?: string;
  /**
   * Secret. Cal.com signs each webhook body with this (HMAC SHA-256, sent in
   * the x-cal-signature-256 header). Without it the Cal.com webhook refuses every call.
   */
  CALCOM_WEBHOOK_SECRET?: string;
  /**
   * Secret. Tally signs each webhook body with this signing secret (HMAC SHA-256, base64, sent in the
   * Tally-Signature header). Without it the intake webhook refuses every call.
   */
  TALLY_SIGNING_SECRET?: string;
  /** Secret. Cloudflare Turnstile secret key; the public lead route refuses without it. */
  TURNSTILE_SECRET?: string;
  /** Secret. Website origins allowed to post leads, comma separated (no paths). */
  LEAD_ALLOWED_ORIGINS?: string;
  /** Optional Cloudflare rate limiter for the lead route, per visitor address. */
  LEAD_RATE_LIMIT?: RateLimit;
  /**
   * "on" turns on test mode, only together with ENVIRONMENT=local on
   * localhost (set both in .dev.vars on your computer; see src/lib/testMode.ts).
   */
  TEST_MODE?: string;
  /** Secrets. R2 access key pair for the files bucket (S3 address); the file routes answer 503 without them. */
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  /** Text, set in the Cloudflare dashboard: the Books (Ledgerline) worker address plus /api/v1. */
  LEDGERLINE_API_URL?: string;
  /** Secret. Read-only token made in Books under Settings > TRTS hub access. */
  LEDGERLINE_API_TOKEN?: string;
  /**
   * Service binding to the Books worker (Settings > Bindings, name LEDGERLINE, service ledgerline-ai).
   * Used when set: a Worker cannot call another Worker's web address on the same account or zone.
   */
  LEDGERLINE?: { fetch(request: Request): Promise<Response> };
  /**
   * Federated credential binding to the Workspace Gmail mailbox (wrangler.jsonc "federated_credentials", name GMAIL).
   * No key or secret: Cloudflare and Google Workload Identity Federation do the sign-in. uat first.
   */
  GMAIL?: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  /** Secrets, optional, uat only. A free test Gmail signs in with an OAuth refresh token instead of the Workspace binding. Set in Cloudflare, never in chat. */
  GMAIL_OAUTH_CLIENT_ID?: string;
  GMAIL_OAUTH_CLIENT_SECRET?: string;
  GMAIL_OAUTH_REFRESH_TOKEN?: string;
  /** Secret, optional. Also the key for the AI start page (Anthropic Console key, set in Cloudflare, never in chat). With FIRECRAWL_API_KEY the outreach button researches each company; with this it writes the drafts with Claude. */
  ANTHROPIC_API_KEY?: string;
  /** Secret, optional. Firecrawl key for the outreach research step. */
  FIRECRAWL_API_KEY?: string;
  /** Secret, optional. Shared with the Claude connector Worker; without it the connector routes refuse. */
  CONNECTOR_SECRET?: string;
  /** Address of the Claude connector Worker (https, no path). Set in the Cloudflare dashboard. */
  CLAUDE_CONNECTOR_URL?: string;
  // Public config, set in wrangler.jsonc "vars" and read through src/config.ts.
  PORTAL_URL: string;
  /** Address staff use (hub.), in staff emails and for the address check. */
  HUB_URL: string;
  /** Public key of the Cloudflare Turnstile widget on the sign-in screen (one widget per environment). */
  TURNSTILE_SIGNIN_SITE_KEY: string;
  /** Secret. The sign-in widget's secret key; uat and prod refuse a code request without a passing check. */
  TURNSTILE_SIGNIN_SECRET?: string;
  /** Sender of welcome emails, on the domain verified in Resend. */
  MAIL_FROM: string;
  /** Optional, never on prod. A QA alias that replaces the support and internal addresses, so QA mail can be filtered. */
  MAIL_ALIAS_OVERRIDE?: string;
  /** Cloudflare account that owns the R2 buckets, and the private bucket for client files. */
  R2_ACCOUNT_ID: string;
  R2_FILES_BUCKET: string;
  /**
   * Cloudflare rate limiter for sign-in requests, per visitor address
   * (wrangler.jsonc "ratelimits"). Missing in local tests: then no limit.
   */
  AUTH_RATE_LIMIT?: RateLimit;
}

import type { AdminRecord, PersonRecord } from './lib/directory';

export type Role = 'client' | 'admin';

export interface Session {
  authUserId: string;
  email: string;
  aal: 'aal1' | 'aal2';
}

export interface Variables {
  session: Session;
  accessToken: string;
  person: PersonRecord | null;
  admin: AdminRecord | null;
  /** True when this request is signed in through test mode. */
  testMode?: boolean;
  /** Admin signed in with the emailed code only, on a browser that passed the authenticator within the last 24 hours. */
  trusted?: boolean;
  /** Set by the connector routes after the shared secret passes: the owner the connector acts for. */
  connectorAdminId?: string;
}
