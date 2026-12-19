// Lead check for incoming mail (owner request 19 Dec 2026). For each NEW sender who is not already a contact, the Worker
// scores the message with plain rules (no AI, no cost) and the owner decides on the Leads page. Mail is untrusted data:
// only words are counted, nothing in a message is followed.

export interface ScreenInput {
  email: string;
  name: string;
  subject: string;
  snippet: string;
  body: string;
  toCount: number;
  threadId: string;
}
export interface Screened {
  email: string;
  name: string;
  score: number;
  reasons: string[];
  /** True when the sender is clearly automatic: filed as "not a lead" without asking, and the owner can still reopen it. */
  auto: boolean;
  threadId: string;
  subject: string;
  snippet: string;
}

/** Score at or above this goes to the owner's review list. */
export const REVIEW_AT = 2;

const AUTOMATIC_ADDRESS = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|mailer-daemon|postmaster|bounces?|notifications?|newsletter|news|alerts?)([-_.+@0-9]|$)/i;
const PLATFORM_DOMAINS = [
  'google.com', 'accounts.google.com', 'linkedin.com', 'github.com', 'cloudflare.com', 'resend.com', 'cal.com', 'supabase.io', 'supabase.com',
  'facebookmail.com', 'stripe.com', 'paypal.com', 'squarespace.com', 'docusign.net', 'mailchimp.com', 'sendgrid.net', 'amazonses.com',
];
const MASS_MAIL = /(unsubscribe|view (this )?(email )?in (your )?browser|manage (your )?(email )?preferences|email preferences)/i;
const NOTIFICATION_SUBJECT = /(receipt|invoice|order (confirmation|#)|your order|password|verification code|verify your|security alert|sign[- ]?in|login|payment|shipped|delivery)/i;
const WANTED: [RegExp, string][] = [
  [/\b(e-?learning|learning design|instructional design|training|course|workshop|curriculum)\b/i, 'training or eLearning'],
  [/\b(accessib\w*|wcag|508|screen reader)\b/i, 'accessibility'],
  [/\b(storyline|articulate|rise|captivate|ispring)\b/i, 'an authoring tool you use'],
  [/\b(trauma[- ](responsive|informed)|psychological safety)\b/i, 'trauma-responsive design'],
  [/\b(proposal|quote|estimate|rfp|request for proposal|budget|pricing|rates?)\b/i, 'a proposal, quote or budget'],
  [/\b(your services|work with you|hire you|project|consult\w*|contract)\b/i, 'working with you'],
  [/\b(call|meeting|availability|discovery|chat)\b/i, 'a call or meeting'],
];

const lower = (s: string) => s.trim().toLowerCase();

export function screenSender(m: ScreenInput): Screened {
  const email = lower(m.email);
  const [local = '', domain = ''] = email.split('@');
  const reasons: string[] = [];
  let score = 0;
  let auto = false;
  const base = { email, name: m.name.trim().slice(0, 200), threadId: m.threadId, subject: m.subject.slice(0, 500), snippet: m.snippet.slice(0, 500) };

  if (AUTOMATIC_ADDRESS.test(local)) {
    return { ...base, score: -10, reasons: ['Automatic address (no-reply or notifications)'], auto: true };
  }
  if (PLATFORM_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) {
    return { ...base, score: -10, reasons: [`Comes from a service you use (${domain})`], auto: true };
  }
  const text = `${m.subject}\n${m.snippet}\n${m.body.slice(0, 4000)}`;
  if (MASS_MAIL.test(m.body) || MASS_MAIL.test(m.snippet)) {
    score -= 4;
    reasons.push('Looks like a mass mailing (has an unsubscribe link)');
  }
  if (NOTIFICATION_SUBJECT.test(m.subject)) {
    score -= 3;
    reasons.push('Looks like a receipt or account notice');
  }
  let wanted = 0;
  for (const [re, label] of WANTED) {
    if (wanted >= 3) break;
    if (re.test(text)) {
      wanted += 1;
      score += 2;
      reasons.push(`Mentions ${label}`);
    }
  }
  if (/\s/.test(m.name.trim())) {
    score += 1;
    reasons.push('Written by a named person');
  }
  if (m.toCount === 1) {
    score += 1;
    reasons.push('Sent only to you');
  }
  if (/\?/.test(m.subject + m.snippet)) {
    score += 1;
    reasons.push('Asks a question');
  }
  if (!reasons.length) reasons.push('Nothing in it points to work');
  return { ...base, score, reasons, auto: score < REVIEW_AT };
}
