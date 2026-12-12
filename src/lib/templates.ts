import type { Db } from './db';

/** What applyTemplateToProject needs. adminId is left out when an automation calls it. */
export interface ApplyTemplateInput {
  projectId: string;
  templateId: string;
  /** YYYY-MM-DD. Day 0 of the template. Defaults to today (US Eastern) when left out. */
  kickoffDate?: string;
  adminId?: string | null;
  /** The app clock (tests pass one). */
  now?: Date;
}

export interface ApplyTemplateResult {
  added: number;
  kickoffDate: string;
}

/**
 * Copy a service template's steps into a project, with each due window turned into a real date counted
 * from the kickoff date. The steps are copies: changing the template later never changes the project.
 * Refuses (DbError: not_found, wrong_phase) for an unknown template or project, or a closed project.
 * Reusable by routes and by the automation action that adds steps from a template.
 */
export async function applyTemplateToProject(db: Db, input: ApplyTemplateInput): Promise<ApplyTemplateResult> {
  return db.rpc<ApplyTemplateResult>('apply_template_to_project', {
    adminId: input.adminId ?? null,
    projectId: input.projectId,
    templateId: input.templateId,
    kickoffDate: input.kickoffDate ?? null,
    now: (input.now ?? new Date()).toISOString(),
  });
}
