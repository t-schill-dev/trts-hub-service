// Wording of the daily brief email (staff only). Plain code builds the lists; no AI writes any of it.
// It shows names and titles, never what a client wrote. Placeholders: {brandName}.

export const DAILY_BRIEF_COPY = {
  subject: 'Your daily brief',
  greeting: 'Good morning,',
  intro: 'Here is what is waiting, and what is coming up.',
  groups: {
    waitingOnYou: 'Waiting on you',
    waitingOnClients: 'Waiting on clients',
    dueSoon: 'Coming up this week',
  },
  lists: {
    tasks: 'Tasks for today',
    steps: 'Steps for you to do',
    followUps: 'Follow-ups due',
    messages: 'Client messages to answer',
    clientSteps: 'Steps with clients',
    reviews: 'Work with clients to review',
    dueSteps: 'Steps with a date coming up',
    calls: 'Calls',
  },
  nothing: 'Nothing here.',
  more: 'and {more} more',
  button: 'Open Today',
  footer: '{brandName}. This brief goes to the owner only, once a weekday. You can turn it off in Automations.',
} as const;
