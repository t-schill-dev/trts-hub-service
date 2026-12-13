import type { Deps } from '../app';
import { applyTemplateToProject as applyTemplate } from './templates';

// The "add steps from a template" automation action calls applyTemplateToProject, which delegates to lib/templates.

export interface ApplyTemplateInput {
  projectId: string;
  templateId: string;
}

export interface ApplyTemplateResult {
  /** How many steps were added. */
  added: number;
}

export class TemplatesNotAvailableError extends Error {
  constructor() {
    super('Adding steps from a template is not available yet');
    this.name = 'TemplatesNotAvailableError';
  }
}

/** Adds a template's steps to a project through the shared function (steps are copies; refuses a closed project). */
export async function applyTemplateToProject(deps: Deps, input: ApplyTemplateInput): Promise<ApplyTemplateResult> {
  const r = await applyTemplate(deps.db, { projectId: input.projectId, templateId: input.templateId, now: deps.now() });
  return { added: r.added };
}
