// Renamed API paths. A request to the new path is served by the existing handler at the old path,
// so clients built before the rename keep working. Both names are live until the UAT merge; after that the
// old paths can be deleted together with this table.
//
// Format: [method, new path, old path]. Path parameters (:id) keep their names.
// Organization routes that share one new path between two handlers are not listed (see the mapping).
export const ROUTE_ALIASES: ReadonlyArray<readonly [string, string, string]> = [
  ["GET", "/api/admin/organizations/:id/actions", "/api/admin/clients/:id/actions"],
  ["POST", "/api/admin/organizations/:id/actions", "/api/admin/clients/:id/actions"],
  ["GET", "/api/admin/organizations/:id/preview", "/api/admin/clients/:id/preview"],
  ["POST", "/api/admin/organizations/:id/archive", "/api/admin/clients/:id/archive"],
  ["GET", "/api/admin/organizations/:id/delete-summary", "/api/admin/clients/:id/delete-summary"],
  ["POST", "/api/admin/organizations/:id/delete", "/api/admin/clients/:id/delete"],
  ["POST", "/api/admin/organizations/:id/start-project", "/api/admin/clients/:id/start-project"],
  ["PATCH", "/api/admin/organizations/:id", "/api/admin/clients/:id"],
  ["POST", "/api/admin/organizations/:id/invitations", "/api/admin/clients/:id/invitations"],
  ["POST", "/api/admin/organizations/:id/people-limit", "/api/admin/clients/:id/people-limit"],
  ["GET", "/api/admin/organizations/:id/signing-counter", "/api/admin/clients/:id/signing-counter"],
  ["GET", "/api/admin/organizations/:id/approvals.csv", "/api/admin/clients/:id/approvals.csv"],
  ["GET", "/api/admin/organizations/:id/approvals.pdf", "/api/admin/clients/:id/approvals.pdf"],
  ["GET", "/api/admin/organizations/:id/do-not-contact", "/api/admin/clients/:id/do-not-contact"],
  ["POST", "/api/admin/organizations/:id/do-not-contact", "/api/admin/clients/:id/do-not-contact"],
  ["GET", "/api/admin/organizations/:id/follow-up", "/api/admin/clients/:id/follow-up"],
  ["PUT", "/api/admin/organizations/:id/follow-up/:key", "/api/admin/clients/:id/follow-up/:key"],
  ["DELETE", "/api/admin/organizations/:id/follow-up/:key", "/api/admin/clients/:id/follow-up/:key"],
  ["DELETE", "/api/admin/organizations/:id/follow-up", "/api/admin/clients/:id/follow-up"],
  ["POST", "/api/admin/organizations/:id/call-missed", "/api/admin/clients/:id/call-missed"],
  ["GET", "/api/admin/pipeline/board", "/api/admin/crm/board"],
  ["POST", "/api/admin/organizations/imports", "/api/admin/crm/imports"],
  ["GET", "/api/admin/organizations/imports", "/api/admin/crm/imports"],
  ["POST", "/api/admin/organizations/imports/:id/undo", "/api/admin/crm/imports/:id/undo"],
  ["GET", "/api/admin/pipeline/settings", "/api/admin/crm/pipeline-settings"],
  ["POST", "/api/admin/pipeline/add", "/api/admin/crm/pipeline/add"],
  ["GET", "/api/admin/quiet-leads", "/api/admin/crm/quiet-leads"],
  ["POST", "/api/admin/pipeline/move", "/api/admin/crm/pipeline/move"],
  ["POST", "/api/admin/organizations/:id/rfp", "/api/admin/crm/contacts/:id/rfp"],
  ["GET", "/api/admin/revenue", "/api/admin/crm/revenue"],
  ["POST", "/api/admin/organizations/:id/organization", "/api/admin/crm/contacts/:id/organization"],
  ["POST", "/api/admin/organizations/:id/dismiss-duplicate", "/api/admin/crm/contacts/:id/dismiss-duplicate"],
  ["POST", "/api/admin/organizations/duplicates", "/api/admin/crm/duplicates"],
  ["POST", "/api/admin/organizations/:id/merge", "/api/admin/crm/contacts/:id/merge"],
  ["POST", "/api/admin/organizations/:id/people/:personId", "/api/admin/crm/contacts/:id/people/:personId"],
  ["POST", "/api/admin/organizations/:id/portal-people/:personId", "/api/admin/crm/contacts/:id/portal-people/:personId"],
  ["POST", "/api/admin/organizations/:id/people/:personId/remove", "/api/admin/crm/contacts/:id/people/:personId/remove"],
  ["POST", "/api/admin/organizations/:id/invite", "/api/admin/crm/contacts/:id/invite"],
  ["GET", "/api/admin/today", "/api/admin/crm/today"],
  ["GET", "/api/admin/tasks", "/api/admin/crm/tasks"],
  ["POST", "/api/admin/tasks", "/api/admin/crm/tasks"],
  ["PATCH", "/api/admin/tasks/:id", "/api/admin/crm/tasks/:id"],
  ["POST", "/api/admin/tasks/:id/done", "/api/admin/crm/tasks/:id/done"],
  ["GET", "/api/admin/funnel", "/api/admin/crm/funnel"],
  ["GET", "/api/admin/organizations/:id/files", "/api/admin/clients/:id/files"],
  ["GET", "/api/admin/organizations/:id/downloads", "/api/admin/clients/:id/downloads"],
  ["POST", "/api/admin/organizations/:id/files/upload", "/api/admin/clients/:id/files/upload"],
  ["GET", "/api/admin/organizations/:id/intake-answers", "/api/admin/clients/:id/intake-answers"],
  // Read and write models that used to share one path. Each now has its own name, matching the screen
  // that uses it: the Contact tab (organizations/:id), the Project tab (organizations/:id/project), and the
  // client list and create-client wizard (projects).
  ["GET", "/api/admin/projects", "/api/admin/clients"],
  ["POST", "/api/admin/projects", "/api/admin/clients"],
  ["GET", "/api/admin/organizations/:id/project", "/api/admin/clients/:id"],
  ["POST", "/api/admin/organizations/:id/project/people", "/api/admin/clients/:id/people"],
  ["POST", "/api/admin/organizations/:id/project/notes", "/api/admin/clients/:id/notes"],
  ["GET", "/api/admin/organizations", "/api/admin/crm/contacts"],
  ["GET", "/api/admin/organizations/:id", "/api/admin/crm/contacts/:id"],
  ["POST", "/api/admin/organizations", "/api/admin/crm/leads"],
  ["POST", "/api/admin/organizations/:id/people", "/api/admin/crm/contacts/:id/people"],
  ["POST", "/api/admin/organizations/:id/notes", "/api/admin/crm/contacts/:id/notes"],
];

const pattern = (p: string) =>
  new RegExp("^" + p.split("/").map((s) => (s.startsWith(":") ? "([^/]+)" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/") + "$");

// Literal paths first, so /organizations/imports is not taken for /organizations/:id.
const BY_SPECIFICITY = [...ROUTE_ALIASES].sort(
  (a, b) => (a[1].split(':').length - b[1].split(':').length),
);

/** The old path for a request to a new path, or null when the request is not a renamed route. */
export function legacyPathFor(method: string, path: string): string | null {
  for (const [m, to, from] of BY_SPECIFICITY) {
    if (m !== method) continue;
    const hit = pattern(to).exec(path);
    if (!hit) continue;
    let i = 1;
    return from.replace(/:[A-Za-z]+/g, () => hit[i++]!);
  }
  return null;
}
