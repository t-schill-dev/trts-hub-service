// Routes that changed name. The old path (left column) still works: it is answered by the current handler
// (right column). Old paths are kept until the UAT merge, when deployed builds have moved on; then delete
// this table and the middleware in app.ts that uses it.
//
// Format: [method, old path, current path]. Path parameters (:id) keep their names.
export const ROUTE_ALIASES: ReadonlyArray<readonly [string, string, string]> = [
  ["GET", "/api/admin/clients/:id/actions", "/api/admin/organizations/:id/actions"],
  ["POST", "/api/admin/clients/:id/actions", "/api/admin/organizations/:id/actions"],
  ["GET", "/api/admin/clients", "/api/admin/projects"],
  ["GET", "/api/admin/clients/:id", "/api/admin/organizations/:id/project"],
  ["GET", "/api/admin/clients/:id/preview", "/api/admin/organizations/:id/preview"],
  ["POST", "/api/admin/clients/:id/archive", "/api/admin/organizations/:id/archive"],
  ["GET", "/api/admin/clients/:id/delete-summary", "/api/admin/organizations/:id/delete-summary"],
  ["POST", "/api/admin/clients/:id/delete", "/api/admin/organizations/:id/delete"],
  ["POST", "/api/admin/clients/:id/start-project", "/api/admin/organizations/:id/start-project"],
  ["POST", "/api/admin/clients", "/api/admin/projects"],
  ["PATCH", "/api/admin/clients/:id", "/api/admin/organizations/:id"],
  ["POST", "/api/admin/clients/:id/invitations", "/api/admin/organizations/:id/invitations"],
  ["POST", "/api/admin/clients/:id/people", "/api/admin/organizations/:id/project/people"],
  ["POST", "/api/admin/clients/:id/people-limit", "/api/admin/organizations/:id/people-limit"],
  ["POST", "/api/admin/clients/:id/notes", "/api/admin/organizations/:id/project/notes"],
  ["GET", "/api/admin/clients/:id/signing-counter", "/api/admin/organizations/:id/signing-counter"],
  ["GET", "/api/admin/clients/:id/approvals.csv", "/api/admin/organizations/:id/approvals.csv"],
  ["GET", "/api/admin/clients/:id/approvals.pdf", "/api/admin/organizations/:id/approvals.pdf"],
  ["GET", "/api/admin/clients/:id/do-not-contact", "/api/admin/organizations/:id/do-not-contact"],
  ["POST", "/api/admin/clients/:id/do-not-contact", "/api/admin/organizations/:id/do-not-contact"],
  ["GET", "/api/admin/clients/:id/follow-up", "/api/admin/organizations/:id/follow-up"],
  ["PUT", "/api/admin/clients/:id/follow-up/:key", "/api/admin/organizations/:id/follow-up/:key"],
  ["DELETE", "/api/admin/clients/:id/follow-up/:key", "/api/admin/organizations/:id/follow-up/:key"],
  ["DELETE", "/api/admin/clients/:id/follow-up", "/api/admin/organizations/:id/follow-up"],
  ["POST", "/api/admin/clients/:id/call-missed", "/api/admin/organizations/:id/call-missed"],
  ["GET", "/api/admin/crm/board", "/api/admin/pipeline/board"],
  ["GET", "/api/admin/crm/contacts", "/api/admin/organizations"],
  ["GET", "/api/admin/crm/contacts/:id", "/api/admin/organizations/:id"],
  ["POST", "/api/admin/crm/leads", "/api/admin/organizations"],
  ["POST", "/api/admin/crm/imports", "/api/admin/organizations/imports"],
  ["GET", "/api/admin/crm/imports", "/api/admin/organizations/imports"],
  ["POST", "/api/admin/crm/imports/:id/undo", "/api/admin/organizations/imports/:id/undo"],
  ["GET", "/api/admin/crm/pipeline-settings", "/api/admin/pipeline/settings"],
  ["POST", "/api/admin/crm/pipeline/add", "/api/admin/pipeline/add"],
  ["GET", "/api/admin/crm/quiet-leads", "/api/admin/quiet-leads"],
  ["POST", "/api/admin/crm/pipeline/move", "/api/admin/pipeline/move"],
  ["GET", "/api/admin/crm/todays-few", "/api/admin/today/picks"],
  ["POST", "/api/admin/crm/todays-few/add", "/api/admin/today/picks/add"],
  ["POST", "/api/admin/crm/deals/:id/stage", "/api/admin/deals/:id/stage"],
  ["POST", "/api/admin/crm/contacts/:id/rfp", "/api/admin/organizations/:id/rfp"],
  ["POST", "/api/admin/crm/deals/:id/proposal-sent", "/api/admin/deals/:id/proposal-sent"],
  ["POST", "/api/admin/crm/deals/:id/proposal", "/api/admin/deals/:id/proposal"],
  ["GET", "/api/admin/crm/revenue", "/api/admin/revenue"],
  ["POST", "/api/admin/crm/deals/:id/follow-up", "/api/admin/deals/:id/follow-up"],
  ["POST", "/api/admin/crm/contacts/:id/notes", "/api/admin/organizations/:id/notes"],
  ["POST", "/api/admin/crm/contacts/:id/organization", "/api/admin/organizations/:id/organization"],
  ["POST", "/api/admin/crm/contacts/:id/dismiss-duplicate", "/api/admin/organizations/:id/dismiss-duplicate"],
  ["POST", "/api/admin/crm/duplicates", "/api/admin/organizations/duplicates"],
  ["POST", "/api/admin/crm/contacts/:id/merge", "/api/admin/organizations/:id/merge"],
  ["POST", "/api/admin/crm/contacts/:id/people", "/api/admin/organizations/:id/people"],
  ["POST", "/api/admin/crm/contacts/:id/people/:personId", "/api/admin/organizations/:id/people/:personId"],
  ["POST", "/api/admin/crm/contacts/:id/portal-people/:personId", "/api/admin/organizations/:id/portal-people/:personId"],
  ["POST", "/api/admin/crm/contacts/:id/people/:personId/remove", "/api/admin/organizations/:id/people/:personId/remove"],
  ["POST", "/api/admin/crm/contacts/:id/invite", "/api/admin/organizations/:id/invite"],
  ["GET", "/api/admin/crm/today", "/api/admin/today"],
  ["GET", "/api/admin/crm/tasks", "/api/admin/tasks"],
  ["POST", "/api/admin/crm/tasks", "/api/admin/tasks"],
  ["PATCH", "/api/admin/crm/tasks/:id", "/api/admin/tasks/:id"],
  ["POST", "/api/admin/crm/tasks/:id/done", "/api/admin/tasks/:id/done"],
  ["GET", "/api/admin/crm/funnel", "/api/admin/funnel"],
  ["POST", "/api/admin/crm/links", "/api/admin/links"],
  ["GET", "/api/admin/client-notifications", "/api/admin/notifications"],
  ["POST", "/api/admin/client-notifications/read", "/api/admin/notifications/read"],
  ["POST", "/api/admin/client-notifications/delete", "/api/admin/notifications/delete"],
  ["GET", "/api/admin/clients/:id/files", "/api/admin/organizations/:id/files"],
  ["GET", "/api/admin/clients/:id/downloads", "/api/admin/organizations/:id/downloads"],
  ["POST", "/api/admin/clients/:id/files/upload", "/api/admin/organizations/:id/files/upload"],
  ["GET", "/api/admin/clients/:id/intake-answers", "/api/admin/organizations/:id/intake-answers"],
];

const pattern = (p: string) =>
  new RegExp("^" + p.split("/").map((s) => (s.startsWith(":") ? "([^/]+)" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/") + "$");

// Literal paths first, so an old literal path is not taken for a parameter path.
const BY_SPECIFICITY = [...ROUTE_ALIASES].sort(
  (a, b) => (a[1].split(":").length - b[1].split(":").length),
);

/** The current path for a request to an old path, or null when the request is not to a renamed route. */
export function canonicalPathFor(method: string, path: string): string | null {
  for (const [m, from, to] of BY_SPECIFICITY) {
    if (m !== method) continue;
    const hit = pattern(from).exec(path);
    if (!hit) continue;
    let i = 1;
    return to.replace(/:[A-Za-z]+/g, () => hit[i++]!);
  }
  return null;
}
