import type { Deps } from '../app';

// Weekly client update drafts (A9). Plain code, no AI, no email: on Fridays from 12:00 US Eastern the database writes one
// staff-only draft per active project from the week's finished steps and new files (weekly_drafts_generate). The owner
// reads it on Today and sends it by hand. Safe to run every tick: each project and week is written once.
export async function runWeeklyDrafts(deps: Deps): Promise<number> {
  return deps.db.rpc<number>('weekly_drafts_generate', { now: deps.now().toISOString() });
}
