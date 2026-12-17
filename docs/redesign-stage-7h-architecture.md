# Stage 7H production workspace architecture

Stage 7G's administrative and employee checklist endpoints share the same
sequence validation and transactional confirmation service in
`server/outstanding-production.js`. The existing renderer is in
`public/production-progress.js`. Reviewed calendar checklist links, receipt
history, and New York split-calendar audit delivery remain authoritative.
Employee Today's Production still has a separate generic milestone rendering
path. The redesign should preserve that path for unlinked calendar milestones
and legacy batches.

The six-week admin calendar renders authoritative schedule days in
`public/admin-calendar-view.js` using the existing day editor. Separate
forecast, allocation and capacity overlays are currently injected in every
week or day. The redesigned calendar will keep the editor and Move Cook
workflow, move the Production Needs report into an on-demand panel, and read
existing allocation rows for active work. Independent task scheduling goes
through the existing allocation preview, revision and save endpoints.

The Outstanding Production service joins schedule days, permanent identity,
saved forecast profile versions, current allocation revisions, observed
checklist links and durable receipts. The manufacturing progress service
already computes expected progress, confirmed labor weight, remaining work,
and deadline evidence. Use those fields in a shared work projection.
A date, an available forecast, or an allocation can establish scheduling.
Neither establishes that a batch started. Actual recorded labor, confirmed
manufacturing evidence or explicit operational progress can establish activity.
A historical batch with no such evidence may require review. Distinct
regulatory milestones remain separate.

Illinois primary, New York legacy split and New York single-store should use
the same read models, renderer and existing write services. No database
authority, schema, identity, or dependency change is needed.
