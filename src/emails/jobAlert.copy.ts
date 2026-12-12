// Wording of the "a scheduled job failed" email (owner only, once a day per job). It names the job and gives a short
// reason code, never an error message or anything a client wrote. Placeholders: {job}, {reason}, {count}, {brandName}.

export const JOB_ALERT_COPY = {
  subject: 'A scheduled job needs a look: {job}',
  greeting: 'Hello,',
  intro: 'The scheduled job "{job}" did not finish its last run. It tries again every few minutes, so it may fix itself.',
  sectionHeading: 'What we know',
  sectionBody: 'Reason: {reason}. Failed runs in a row: {count}.',
  nextHeading: 'What to do',
  nextBody: 'Open Today to see the flag. If it keeps coming back, check the Worker logs in Cloudflare. If the database is paused, open Supabase and click Restore project.',
  button: 'Open Today',
  footer: '{brandName}. This email goes to the owner only, at most once a day for each job. You can turn it off in Automations.',
} as const;
