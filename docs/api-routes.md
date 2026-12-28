# API routes

Generated from the code: every route definition in `src/routes/`, with who may call it. Paths are the current names. The old names in the last table still answer until the UAT merge (see `src/routeAliases.ts`).

Who may call a route, from the guards on it in the code:

- **Owner only (second step):** staff with the owner role, and a second sign-in step (authenticator code) in this session.
- **Staff (second step):** a signed-in staff member with the second sign-in step.
- **Staff:** a signed-in staff member (no second step).
- **Client:** a signed-in client.
- **Signed in:** any signed-in person (the current-person route).
- **Public:** no session. Webhooks, sign-in, website intake and the connector have their own shared-secret or origin checks.

Total: 282 routes.

## /api/.../(root)

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/me` | Signed in | me.ts |

## /api/.../actions

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/me/actions` | Client | actions.ts |
| POST | `/api/admin/actions/:id/status` | Staff (second step) | actions.ts |
| POST | `/api/me/actions/:id/done` | Client | actions.ts |

## /api/.../ai

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/ai` | Owner only (second step) | aiStart.ts |
| POST | `/api/admin/ai/drafts/:id/discard` | Owner only (second step) | aiStart.ts |
| POST | `/api/admin/ai/preview` | Owner only (second step) | aiStart.ts |
| POST | `/api/admin/ai/send` | Owner only (second step) | aiStart.ts |

## /api/.../automations

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/automations/rules/:id` | Staff (second step) | automations.ts |
| DELETE | `/api/admin/automations/templates/:id` | Staff (second step) | automations.ts |
| GET | `/api/admin/automations` | Staff (second step) | automations.ts |
| POST | `/api/admin/automations/lost-keep-days` | Staff (second step) | automations.ts |
| POST | `/api/admin/automations/paused` | Staff (second step) | automations.ts |
| POST | `/api/admin/automations/rules` | Staff (second step) | automations.ts |
| POST | `/api/admin/automations/rules/:id/enabled` | Staff (second step) | automations.ts |
| POST | `/api/admin/automations/templates` | Staff (second step) | automations.ts |
| PUT | `/api/admin/automations/rules/:id` | Staff (second step) | automations.ts |
| PUT | `/api/admin/automations/templates/:id` | Staff (second step) | automations.ts |

## /api/.../books

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/books/:what` | Staff (second step) | books.ts |

## /api/.../calcom

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/webhooks/calcom` | Public (own check) | calcom.ts |

## /api/.../calendar

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/calendar/links/:id` | Staff (second step) | calendar.ts |
| GET | `/api/admin/calendar` | Staff (second step) | calendar.ts |
| GET | `/api/admin/calendar/links` | Staff (second step) | calendar.ts |
| PATCH | `/api/admin/calendar/links/:id` | Staff (second step) | calendar.ts |
| POST | `/api/admin/calendar/links` | Staff (second step) | calendar.ts |

## /api/.../client-inbox

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/client-inbox` | Staff (second step) | deliverables.ts |
| GET | `/api/admin/client-inbox/:id` | Staff (second step) | deliverables.ts |
| POST | `/api/admin/client-inbox/:id/seen` | Staff (second step) | deliverables.ts |

## /api/.../connector

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/admin/connector/approve` | Owner only (second step) | connector.ts |

## /api/.../daily-brief

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/daily-brief` | Staff (second step) | automations.ts |
| POST | `/api/admin/daily-brief` | Staff (second step) | automations.ts |

## /api/.../deals

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/admin/deals/:id/follow-up` | Staff (second step) | crm.ts |
| POST | `/api/admin/deals/:id/proposal` | Staff (second step) | crm.ts |
| POST | `/api/admin/deals/:id/proposal-sent` | Staff (second step) | crm.ts |
| POST | `/api/admin/deals/:id/stage` | Staff (second step) | crm.ts |

## /api/.../deliverables

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/deliverables/:id` | Staff (second step) | deliverables.ts |
| GET | `/api/me/deliverables` | Client | deliverables.ts |
| PATCH | `/api/admin/deliverables/:id` | Staff (second step) | deliverables.ts |
| POST | `/api/admin/deliverables/:id/approve` | Staff (second step) | deliverables.ts |
| POST | `/api/admin/deliverables/:id/move` | Staff (second step) | deliverables.ts |
| POST | `/api/admin/deliverables/:id/rounds` | Staff (second step) | deliverables.ts |

## /api/.../documenso

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/documenso/counts` | Staff (second step) | adminConsole.ts |
| POST | `/api/webhooks/documenso` | Public (own check) | documenso.ts |

## /api/.../drafts

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/drafts` | Staff (second step) | drafts.ts |
| POST | `/api/admin/drafts/:id` | Staff (second step) | drafts.ts |
| POST | `/api/admin/drafts/:id/refine` | Staff (second step) | drafts.ts |
| PUT | `/api/admin/drafts/:id` | Staff (second step) | drafts.ts |

## /api/.../email

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/email/labels/:id` | Owner only (second step) | mail.ts |
| DELETE | `/api/admin/email/rules/:id` | Owner only (second step) | mail.ts |
| DELETE | `/api/admin/email/templates/:id` | Owner only (second step) | mail.ts |
| GET | `/api/admin/email/connection` | Staff (second step) | gmailStatus.ts |
| GET | `/api/admin/email/labels` | Owner only (second step) | mail.ts |
| GET | `/api/admin/email/leads` | Owner only (second step) | mail.ts |
| GET | `/api/admin/email/rules` | Owner only (second step) | mail.ts |
| GET | `/api/admin/email/signatures` | Owner only (second step) | mail.ts |
| GET | `/api/admin/email/templates` | Owner only (second step) | mail.ts |
| GET | `/api/admin/email/threads` | Owner only (second step) | mail.ts |
| GET | `/api/admin/email/threads/:id` | Owner only (second step) | mail.ts |
| GET | `/api/admin/email/threads/:id/html` | Owner only (second step) | mail.ts |
| GET | `/api/admin/email/unread` | Owner only (second step) | mail.ts |
| POST | `/api/admin/email/labels` | Owner only (second step) | mail.ts |
| POST | `/api/admin/email/leads/decide` | Owner only (second step) | mail.ts |
| POST | `/api/admin/email/rules` | Owner only (second step) | mail.ts |
| POST | `/api/admin/email/send` | Owner only (second step) | mail.ts |
| POST | `/api/admin/email/sync` | Owner only (second step) | mail.ts |
| POST | `/api/admin/email/templates` | Owner only (second step) | mail.ts |
| POST | `/api/admin/email/threads/:id/action` | Owner only (second step) | mail.ts |
| POST | `/api/admin/email/threads/:id/label` | Owner only (second step) | mail.ts |
| PUT | `/api/admin/email/templates/:id` | Owner only (second step) | mail.ts |

## /api/.../files

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/files/:id` | Staff (second step) | files.ts |
| DELETE | `/api/me/files/:id` | Client | files.ts |
| GET | `/api/admin/files/:id/download` | Staff (second step) | files.ts |
| GET | `/api/me/files` | Client | files.ts |
| GET | `/api/me/files/:id/download` | Client | files.ts |
| POST | `/api/admin/files/:id/complete` | Staff (second step) | files.ts |
| POST | `/api/me/files/:id/complete` | Client | files.ts |
| POST | `/api/me/files/upload` | Client | files.ts |

## /api/.../follow-up-timing

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/follow-up-timing/:key` | Staff (second step) | automations.ts |
| GET | `/api/admin/follow-up-timing` | Staff (second step) | automations.ts |
| POST | `/api/admin/follow-up-timing` | Staff (second step) | automations.ts |
| POST | `/api/admin/follow-up-timing/:key/reset` | Staff (second step) | automations.ts |
| POST | `/api/admin/follow-up-timing/reset-all-contacts` | Staff (second step) | automations.ts |
| PUT | `/api/admin/follow-up-timing/:key` | Staff (second step) | automations.ts |

## /api/.../funnel

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/funnel` | Staff (second step) | crm.ts |

## /api/.../inbox

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/inbox/notes/:id` | Staff (second step) | inbox.ts |
| GET | `/api/admin/inbox` | Staff (second step) | inbox.ts |
| GET | `/api/admin/inbox/:id` | Staff (second step) | inbox.ts |
| GET | `/api/admin/inbox/items` | Staff (second step) | inbox.ts |
| GET | `/api/admin/inbox/task-links` | Staff (second step) | inbox.ts |
| POST | `/api/admin/inbox/:id/done` | Staff (second step) | inbox.ts |
| POST | `/api/admin/inbox/:id/notes` | Staff (second step) | inbox.ts |
| POST | `/api/admin/inbox/:id/read` | Staff (second step) | inbox.ts |
| POST | `/api/admin/inbox/items/:id/state` | Staff (second step) | inbox.ts |
| POST | `/api/admin/inbox/messages/:id/task` | Staff (second step) | inbox.ts |
| PUT | `/api/admin/inbox/notes/:id` | Staff (second step) | inbox.ts |
| PUT | `/api/admin/inbox/tasks/:id` | Staff (second step) | inbox.ts |

## /api/.../invoices

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/invoices/:id` | Staff (second step) | invoices.ts |
| GET | `/api/admin/invoices` | Staff (second step) | invoices.ts |
| GET | `/api/admin/payment-suggestions` | Staff (second step) | invoices.ts |
| GET | `/api/me/invoices` | Client | invoices.ts |
| PATCH | `/api/admin/invoices/:id` | Staff (second step) | invoices.ts |
| POST | `/api/admin/invoices/:id/status` | Staff (second step) | invoices.ts |
| POST | `/api/admin/invoices/check-payments` | Staff (second step) | invoices.ts |
| POST | `/api/admin/payment-suggestions/:id` | Staff (second step) | invoices.ts |

## /api/.../job-flags

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/job-flags` | Staff (second step) | automations.ts |
| POST | `/api/admin/job-flags/:job/ack` | Staff (second step) | automations.ts |
| POST | `/api/admin/job-flags/email` | Staff (second step) | automations.ts |

## /api/.../leads

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/connector/leads` | Public (own check) | connector.ts |
| POST | `/api/public/leads` | Public (own check) | leads.ts |

## /api/.../links

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/admin/links` | Staff (second step) | crm.ts |
| POST | `/api/public/links/visit` | Public (own check) | leads.ts |

## /api/.../marketing

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/marketing/accounts/:id` | Staff (second step) | marketing.ts |
| GET | `/api/admin/marketing/accounts` | Staff (second step) | marketing.ts |
| POST | `/api/admin/marketing/accounts` | Staff (second step) | marketing.ts |
| PUT | `/api/admin/marketing/accounts/:id` | Staff (second step) | marketing.ts |

## /api/.../mfa

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/mfa` | Staff | admin.ts |
| POST | `/api/admin/mfa/enroll` | Staff | admin.ts |
| POST | `/api/admin/mfa/verify` | Staff | admin.ts |

## /api/.../notes

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/notes/:id` | Staff (second step) | adminConsole.ts |
| PATCH | `/api/admin/notes/:id` | Staff (second step) | adminConsole.ts |

## /api/.../notifications

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/notifications` | Staff (second step) | deliverables.ts |
| GET | `/api/me/notifications` | Client | notifications.ts |
| POST | `/api/admin/notifications/delete` | Staff (second step) | deliverables.ts |
| POST | `/api/admin/notifications/read` | Staff (second step) | deliverables.ts |
| POST | `/api/me/notifications/read` | Client | notifications.ts |

## /api/.../organizations

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/organizations/:id/follow-up` | Staff (second step) | automations.ts |
| DELETE | `/api/admin/organizations/:id/follow-up/:key` | Staff (second step) | automations.ts |
| GET | `/api/admin/organizations` | Staff (second step) | crm.ts |
| GET | `/api/admin/organizations/:id` | Staff (second step) | crm.ts |
| GET | `/api/admin/organizations/:id/actions` | Staff (second step) | actions.ts |
| GET | `/api/admin/organizations/:id/approvals.csv` | Owner only (second step) | approvalsExport.ts |
| GET | `/api/admin/organizations/:id/approvals.pdf` | Owner only (second step) | approvalsExport.ts |
| GET | `/api/admin/organizations/:id/delete-summary` | Staff (second step) | adminConsole.ts |
| GET | `/api/admin/organizations/:id/do-not-contact` | Staff (second step) | automations.ts |
| GET | `/api/admin/organizations/:id/downloads` | Staff (second step) | files.ts |
| GET | `/api/admin/organizations/:id/files` | Staff (second step) | files.ts |
| GET | `/api/admin/organizations/:id/follow-up` | Staff (second step) | automations.ts |
| GET | `/api/admin/organizations/:id/intake-answers` | Staff (own check) | templates.ts |
| GET | `/api/admin/organizations/:id/preview` | Staff (second step) | adminConsole.ts |
| GET | `/api/admin/organizations/:id/project` | Staff (second step) | adminConsole.ts |
| GET | `/api/admin/organizations/:id/signing-counter` | Staff (second step) | adminConsole.ts |
| GET | `/api/admin/organizations/imports` | Staff (second step) | crm.ts |
| PATCH | `/api/admin/organizations/:id` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/organizations` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/:id/actions` | Staff (second step) | actions.ts |
| POST | `/api/admin/organizations/:id/archive` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/organizations/:id/call-missed` | Staff (second step) | automations.ts |
| POST | `/api/admin/bookings/:uid/no-show` | Staff (second step), owner only | automations.ts |
| POST | `/api/admin/organizations/:id/delete` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/organizations/:id/dismiss-duplicate` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/:id/do-not-contact` | Staff (second step) | automations.ts |
| POST | `/api/admin/organizations/:id/files/upload` | Staff (second step) | files.ts |
| POST | `/api/admin/organizations/:id/invitations` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/organizations/:id/invite` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/:id/merge` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/:id/notes` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/:id/organization` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/bulk-update` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/:id/people` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/:id/people-limit` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/organizations/:id/people/:personId` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/:id/people/:personId/remove` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/:id/portal-people/:personId` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/:id/project/notes` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/organizations/:id/project/people` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/organizations/:id/rfp` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/:id/start-project` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/organizations/duplicates` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/imports` | Staff (second step) | crm.ts |
| POST | `/api/admin/organizations/imports/:id/undo` | Staff (second step) | crm.ts |
| PUT | `/api/admin/organizations/:id/follow-up/:key` | Staff (second step) | automations.ts |

## /api/.../outreach

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/outreach` | Staff (second step) | outreach.ts |
| GET | `/api/admin/outreach/connector` | Staff (second step) | outreach.ts |
| GET | `/api/admin/outreach/pending` | Staff (second step) | outreach.ts |
| POST | `/api/admin/outreach/connector` | Staff (second step) | outreach.ts |
| POST | `/api/admin/outreach/drafts` | Staff (second step) | outreach.ts |
| POST | `/api/admin/outreach/pending/:id` | Staff (second step) | outreach.ts |
| POST | `/api/admin/outreach/report` | Staff (second step) | outreach.ts |
| POST | `/api/admin/outreach/settings` | Staff (second step) | outreach.ts |

## /api/.../overdue

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/overdue` | Staff (second step) | notifications.ts |

## /api/.../overview

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/me/overview` | Client | clientSteps.ts |

## /api/.../people

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/admin/people/:id/invitation` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/people/:id/reactivate` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/people/:id/remove` | Staff (second step) | adminConsole.ts |

## /api/.../ping

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/ping` | Staff | admin.ts |

## /api/.../pipeline

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/pipeline/board` | Staff (second step) | crm.ts |
| GET | `/api/admin/pipeline/settings` | Staff (second step) | crm.ts |
| POST | `/api/admin/pipeline/add` | Staff (second step) | crm.ts |
| POST | `/api/admin/pipeline/move` | Staff (second step) | crm.ts |

## /api/.../project-comments

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/me/project-comments` | Client | deliverables.ts |
| POST | `/api/me/project-comments` | Client | deliverables.ts |

## /api/.../projects

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/projects` | Staff (second step) | adminConsole.ts |
| GET | `/api/admin/projects/:id/comments` | Staff (second step) | deliverables.ts |
| GET | `/api/admin/projects/:id/deliverables` | Staff (second step) | deliverables.ts |
| GET | `/api/admin/projects/:id/stage-windows` | Staff (own check) | templates.ts |
| GET | `/api/admin/projects/:id/weekly-updates` | Staff (second step) | weeklyUpdates.ts |
| GET | `/api/admin/projects/overview` | Staff (second step) | projectsOverview.ts |
| POST | `/api/admin/projects` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/projects/:id/apply-template` | Staff (own check) | templates.ts |
| POST | `/api/admin/projects/:id/approver` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/projects/:id/close` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/projects/:id/comments` | Staff (second step) | deliverables.ts |
| POST | `/api/admin/projects/:id/deliverables` | Staff (second step) | deliverables.ts |
| POST | `/api/admin/projects/:id/invoices` | Staff (second step) | invoices.ts |
| POST | `/api/admin/projects/:id/phase` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/projects/:id/steps` | Staff (own check) | templates.ts |
| POST | `/api/admin/projects/:id/weekly-updates` | Staff (second step) | weeklyUpdates.ts |
| PUT | `/api/admin/projects/:id/stage-windows/:phase` | Staff (own check) | templates.ts |

## /api/.../proposal

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/me/proposal` | Signed in | files.ts |

## /api/.../quick-actions

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/quick-actions/:id` | Owner only (second step) | quickActions.ts |
| GET | `/api/admin/quick-actions` | Owner only (second step) | quickActions.ts |
| POST | `/api/admin/quick-actions` | Owner only (second step) | quickActions.ts |

## /api/.../quiet-leads

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/quiet-leads` | Staff (second step) | crm.ts |

## /api/.../recovery

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/admin/recovery/use` | Staff | admin.ts |

## /api/.../reminders

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/reminders` | Staff (second step) | notifications.ts |
| GET | `/api/me/reminders` | Client | notifications.ts |
| POST | `/api/admin/reminders` | Staff (second step) | notifications.ts |
| PUT | `/api/me/reminders` | Client | notifications.ts |

## /api/.../reports

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/reports/:file` | Owner only (second step) | reports.ts |
| POST | `/api/connector/reports` | Public (own check) | connector.ts |

## /api/.../request-code

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/auth/request-code` | Public, rate-limited | auth.ts |

## /api/.../requirements

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/requirements` | Staff (second step) | requirements.ts |
| GET | `/api/me/requirements` | Client | requirements.ts |
| POST | `/api/admin/requirements/:id/comments` | Staff (second step) | requirements.ts |
| POST | `/api/admin/requirements/:id/status` | Staff (second step) | requirements.ts |
| POST | `/api/me/requirements` | Client | requirements.ts |
| POST | `/api/me/requirements/:id/approve` | Client | requirements.ts |
| POST | `/api/me/requirements/:id/comments` | Client | requirements.ts |

## /api/.../revenue

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/revenue` | Staff (second step) | crm.ts |

## /api/.../rounds

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/admin/rounds/:id/comments` | Staff (second step) | deliverables.ts |
| POST | `/api/me/rounds/:id/comments` | Client | deliverables.ts |
| POST | `/api/me/rounds/:id/decision` | Client | deliverables.ts |
| POST | `/api/me/rounds/:id/viewed` | Client | deliverables.ts |

## /api/.../security

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/security/authenticators/:id` | Staff | admin.ts |
| GET | `/api/admin/security/authenticators` | Staff | admin.ts |
| GET | `/api/admin/security/recovery-codes` | Staff | admin.ts |
| POST | `/api/admin/security/authenticators` | Staff | admin.ts |
| POST | `/api/admin/security/authenticators/confirm` | Staff | admin.ts |
| POST | `/api/admin/security/recovery-codes` | Staff | admin.ts |

## /api/.../sign-out

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/auth/sign-out` | Public (own check) | auth.ts |

## /api/.../signing-counter

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/signing-counter` | Staff (second step) | adminConsole.ts |

## /api/.../staff

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/staff` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/staff` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/staff/:id/remove` | Staff (second step) | adminConsole.ts |

## /api/.../stage-email

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/me/stage-email` | Client | templates.ts |
| PUT | `/api/me/stage-email` | Client | templates.ts |

## /api/.../stage-plan

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/me/stage-plan` | Client | templates.ts |

## /api/.../steps

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/steps/:id/comments` | Staff (second step) | adminConsole.ts |
| GET | `/api/me/steps` | Client | clientSteps.ts |
| GET | `/api/me/steps/:id/comments` | Client | clientSteps.ts |
| PATCH | `/api/admin/steps/:id` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/steps/:id/action` | Staff (second step) | actions.ts |
| POST | `/api/admin/steps/:id/comments` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/steps/:id/move` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/steps/:id/remove` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/steps/:id/resubmit` | Staff (second step) | adminConsole.ts |
| POST | `/api/me/steps/:id/comments` | Client | clientSteps.ts |
| POST | `/api/me/steps/:id/decide` | Client | clientSteps.ts |
| POST | `/api/me/steps/:id/opened` | Client | clientSteps.ts |
| PUT | `/api/admin/steps/:id/comments-on` | Staff (second step) | adminConsole.ts |
| PUT | `/api/admin/steps/:id/upload-items` | Staff (second step) | adminConsole.ts |

## /api/.../tally

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/webhooks/tally` | Public (own check) | tally.ts |

## /api/.../tasks

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/tasks` | Staff (second step) | crm.ts |
| PATCH | `/api/admin/tasks/:id` | Staff (second step) | crm.ts |
| POST | `/api/admin/tasks` | Staff (second step) | crm.ts |
| POST | `/api/admin/tasks/:id/done` | Staff (second step) | crm.ts |

## /api/.../team

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/team/channels/:id` | Staff (second step) | team.ts |
| GET | `/api/admin/team/messages` | Staff (second step) | team.ts |
| GET | `/api/admin/team/summary` | Staff (second step) | team.ts |
| PATCH | `/api/admin/team/channels/:id` | Staff (second step) | team.ts |
| POST | `/api/admin/team/channels` | Staff (second step) | team.ts |
| POST | `/api/admin/team/messages` | Staff (second step) | team.ts |
| POST | `/api/admin/team/messages/:id/reactions` | Staff (second step) | team.ts |

## /api/.../templates

| Method | Path | Who may call | File |
|---|---|---|---|
| DELETE | `/api/admin/templates/:id` | Staff (own check) | templates.ts |
| GET | `/api/admin/templates` | Staff (own check) | templates.ts |
| GET | `/api/admin/templates/:id` | Staff (own check) | templates.ts |
| GET | `/api/admin/templates/default` | Staff (second step) | adminConsole.ts |
| POST | `/api/admin/templates` | Staff (own check) | templates.ts |
| PUT | `/api/admin/templates/:id` | Staff (own check) | templates.ts |
| PUT | `/api/admin/templates/default` | Staff (second step) | adminConsole.ts |

## /api/.../test-sign-in

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/auth/test-sign-in` | Public, rate-limited | auth.ts |

## /api/.../today

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/admin/today` | Staff (second step) | crm.ts |
| GET | `/api/admin/today/picks` | Staff (second step) | crm.ts |
| POST | `/api/admin/today/picks/add` | Staff (second step) | crm.ts |

## /api/.../upload-items

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/admin/upload-items/:id/received` | Staff (second step) | adminConsole.ts |

## /api/.../verify-code

| Method | Path | Who may call | File |
|---|---|---|---|
| POST | `/api/auth/verify-code` | Public, rate-limited | auth.ts |

## /api/.../weekly-updates

| Method | Path | Who may call | File |
|---|---|---|---|
| GET | `/api/me/weekly-updates` | Client | weeklyUpdates.ts |

## Old names (still answer)

| Method | Old path | Current path |
|---|---|---|
| GET | `/api/admin/clients/:id/actions` | `/api/admin/organizations/:id/actions` |
| POST | `/api/admin/clients/:id/actions` | `/api/admin/organizations/:id/actions` |
| GET | `/api/admin/clients` | `/api/admin/projects` |
| GET | `/api/admin/clients/:id` | `/api/admin/organizations/:id/project` |
| GET | `/api/admin/clients/:id/preview` | `/api/admin/organizations/:id/preview` |
| POST | `/api/admin/clients/:id/archive` | `/api/admin/organizations/:id/archive` |
| GET | `/api/admin/clients/:id/delete-summary` | `/api/admin/organizations/:id/delete-summary` |
| POST | `/api/admin/clients/:id/delete` | `/api/admin/organizations/:id/delete` |
| POST | `/api/admin/clients/:id/start-project` | `/api/admin/organizations/:id/start-project` |
| POST | `/api/admin/clients` | `/api/admin/projects` |
| PATCH | `/api/admin/clients/:id` | `/api/admin/organizations/:id` |
| POST | `/api/admin/clients/:id/invitations` | `/api/admin/organizations/:id/invitations` |
| POST | `/api/admin/clients/:id/people` | `/api/admin/organizations/:id/project/people` |
| POST | `/api/admin/clients/:id/people-limit` | `/api/admin/organizations/:id/people-limit` |
| POST | `/api/admin/clients/:id/notes` | `/api/admin/organizations/:id/project/notes` |
| GET | `/api/admin/clients/:id/signing-counter` | `/api/admin/organizations/:id/signing-counter` |
| GET | `/api/admin/clients/:id/approvals.csv` | `/api/admin/organizations/:id/approvals.csv` |
| GET | `/api/admin/clients/:id/approvals.pdf` | `/api/admin/organizations/:id/approvals.pdf` |
| GET | `/api/admin/clients/:id/do-not-contact` | `/api/admin/organizations/:id/do-not-contact` |
| POST | `/api/admin/clients/:id/do-not-contact` | `/api/admin/organizations/:id/do-not-contact` |
| GET | `/api/admin/clients/:id/follow-up` | `/api/admin/organizations/:id/follow-up` |
| PUT | `/api/admin/clients/:id/follow-up/:key` | `/api/admin/organizations/:id/follow-up/:key` |
| DELETE | `/api/admin/clients/:id/follow-up/:key` | `/api/admin/organizations/:id/follow-up/:key` |
| DELETE | `/api/admin/clients/:id/follow-up` | `/api/admin/organizations/:id/follow-up` |
| POST | `/api/admin/clients/:id/call-missed` | `/api/admin/organizations/:id/call-missed` |
| GET | `/api/admin/crm/board` | `/api/admin/pipeline/board` |
| GET | `/api/admin/crm/contacts` | `/api/admin/organizations` |
| GET | `/api/admin/crm/contacts/:id` | `/api/admin/organizations/:id` |
| POST | `/api/admin/crm/leads` | `/api/admin/organizations` |
| POST | `/api/admin/crm/imports` | `/api/admin/organizations/imports` |
| GET | `/api/admin/crm/imports` | `/api/admin/organizations/imports` |
| POST | `/api/admin/crm/imports/:id/undo` | `/api/admin/organizations/imports/:id/undo` |
| GET | `/api/admin/crm/pipeline-settings` | `/api/admin/pipeline/settings` |
| POST | `/api/admin/crm/pipeline/add` | `/api/admin/pipeline/add` |
| GET | `/api/admin/crm/quiet-leads` | `/api/admin/quiet-leads` |
| POST | `/api/admin/crm/pipeline/move` | `/api/admin/pipeline/move` |
| GET | `/api/admin/crm/todays-few` | `/api/admin/today/picks` |
| POST | `/api/admin/crm/todays-few/add` | `/api/admin/today/picks/add` |
| POST | `/api/admin/crm/deals/:id/stage` | `/api/admin/deals/:id/stage` |
| POST | `/api/admin/crm/contacts/:id/rfp` | `/api/admin/organizations/:id/rfp` |
| POST | `/api/admin/crm/deals/:id/proposal-sent` | `/api/admin/deals/:id/proposal-sent` |
| POST | `/api/admin/crm/deals/:id/proposal` | `/api/admin/deals/:id/proposal` |
| GET | `/api/admin/crm/revenue` | `/api/admin/revenue` |
| POST | `/api/admin/crm/deals/:id/follow-up` | `/api/admin/deals/:id/follow-up` |
| POST | `/api/admin/crm/contacts/:id/notes` | `/api/admin/organizations/:id/notes` |
| POST | `/api/admin/crm/contacts/:id/organization` | `/api/admin/organizations/:id/organization` |
| POST | `/api/admin/crm/contacts/:id/dismiss-duplicate` | `/api/admin/organizations/:id/dismiss-duplicate` |
| POST | `/api/admin/crm/duplicates` | `/api/admin/organizations/duplicates` |
| POST | `/api/admin/crm/contacts/:id/merge` | `/api/admin/organizations/:id/merge` |
| POST | `/api/admin/crm/contacts/:id/people` | `/api/admin/organizations/:id/people` |
| POST | `/api/admin/crm/contacts/:id/people/:personId` | `/api/admin/organizations/:id/people/:personId` |
| POST | `/api/admin/crm/contacts/:id/portal-people/:personId` | `/api/admin/organizations/:id/portal-people/:personId` |
| POST | `/api/admin/crm/contacts/:id/people/:personId/remove` | `/api/admin/organizations/:id/people/:personId/remove` |
| POST | `/api/admin/crm/contacts/:id/invite` | `/api/admin/organizations/:id/invite` |
| GET | `/api/admin/crm/today` | `/api/admin/today` |
| GET | `/api/admin/crm/tasks` | `/api/admin/tasks` |
| POST | `/api/admin/crm/tasks` | `/api/admin/tasks` |
| PATCH | `/api/admin/crm/tasks/:id` | `/api/admin/tasks/:id` |
| POST | `/api/admin/crm/tasks/:id/done` | `/api/admin/tasks/:id/done` |
| GET | `/api/admin/crm/funnel` | `/api/admin/funnel` |
| POST | `/api/admin/crm/links` | `/api/admin/links` |
| GET | `/api/admin/client-notifications` | `/api/admin/notifications` |
| POST | `/api/admin/client-notifications/read` | `/api/admin/notifications/read` |
| POST | `/api/admin/client-notifications/delete` | `/api/admin/notifications/delete` |
| GET | `/api/admin/clients/:id/files` | `/api/admin/organizations/:id/files` |
| GET | `/api/admin/clients/:id/downloads` | `/api/admin/organizations/:id/downloads` |
| POST | `/api/admin/clients/:id/files/upload` | `/api/admin/organizations/:id/files/upload` |
| GET | `/api/admin/clients/:id/intake-answers` | `/api/admin/organizations/:id/intake-answers` |
