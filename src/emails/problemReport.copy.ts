// Wording of the "a client reported a problem" email (to the support address). Placeholders: {name}, {email}, {message},
// {page}, {code}, {at}, {browser}, {note}, {brandName}. The client's own words appear only in the note line.

export const PROBLEM_REPORT_COPY = {
  subject: 'Portal problem: {message}',
  greeting: 'Hello,',
  intro: '{name} ({email}) sent a problem report from the portal. Replying to this email writes to them.',
  detailsHeading: 'What they saw',
  detailsBody: '{message}',
  noteHeading: 'What they were doing',
  noteBody: '{note}',
  noNote: 'They did not add a note.',
  techHeading: 'Details',
  techBody: 'Page: {page}. Error: {code}. Time: {at}. Browser: {browser}.',
  button: 'Open the hub',
  footer: '{brandName}. This email is sent when a client presses Send report. Nothing else is shared.',
} as const;
