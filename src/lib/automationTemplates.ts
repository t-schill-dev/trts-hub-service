import type { Deps } from '../app';

// The "add the steps of a step list" automation action calls applyTemplateToProject. The real function is written
// with the step lists feature (another branch); until it is wired in, this stand-in refuses with a clear error, and
// the run log records "not_available" instead of pretending the steps were added. To wire it: replace the body of
// applyTemplateToProject below (or re-export the real one under the same name and signature).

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

/** Must be safe to run twice for the same project and list (the queue already makes it once per rule and event). */
export async function applyTemplateToProject(_deps: Deps, _input: ApplyTemplateInput): Promise<ApplyTemplateResult> {
  throw new TemplatesNotAvailableError();
}
