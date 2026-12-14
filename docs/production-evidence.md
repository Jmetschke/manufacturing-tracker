# Phase 5 production evidence

Production Tracking starts with an optional phase. Start and switch events record the initial phase. Change Phase writes a server-timestamped event in the current session using the same request ID, active session revision, and transaction as the other timer controls. The reporting code clips each phase interval to the selected Central Time workday range and subtracts intersecting pauses. Cooking, processing, packaging, and unclassified totals partition eligible finalized production time. Open sessions and corrections pending review remain visible for investigation. The app does not infer an end time for abandoned sessions.

## Detailed Task Timer

An employee may opt to link a new detailed timer to their active Production Tracking session. The legacy timer row and its link are inserted together. Start retries return the original timer. Stop, quantity submission, Qty Calculator, administrator edits, and historical rate reports continue to use the original log. Production totals come exclusively from production sessions. Detailed task totals describe an attributable subset of that time. Standalone task totals follow the saved legacy work date and appear separately.

The inspector intersects each completed detail window with the employee's production session windows and removes production pauses. Single-session attribution requires a matching product and a complete, undisputed interval. A unique matching calendar task can supply its permanent task ID. Cross-session, partial, competing, or adjusted intervals require review. Administrators may confirm eligible disjoint intervals for the same product or exclude the link with a reason. A detailed timer with recorded pauses or a duration different from its elapsed interval cannot be allocated reliably because the historical row lacks exact detailed pause boundaries. Quantity stays on the single task log. Legacy name matches are used to flag potential competing timers and never to create historical links. Source edits can require review again.

## Actual production output

The Production Progress disclosure on production cards accepts incremental accepted or rejected output. Each increment has a batch, measurement basis, and optional task or phase. The administrator can confirm the current numeric plan's basis and enter reasoned corrections. A correction appends a new revision and references the event it replaces. An administrator can enter zero to remove a mistaken increment from current totals while retaining the history.

Remaining quantity is the greater of zero and the current confirmed batch target minus accepted whole-batch output recorded in the same basis. Rejected, task-scoped, phase-scoped, and incompatible-basis output appears in separate groups. A change to the numeric target requires a fresh basis confirmation. Repeated entries can be flagged for review. Checklist discrepancies are advisory. Recording a quantity and completing a checklist step remain separate actions. Output follows the permanent batch ID when its calendar date changes.

The application uses its existing shared access codes. Employee updates carry the selected permanent employee ID and a name snapshot. Administrator actions record the administrator role with a reason. Individual administrator identity requires individual accounts. Matching is exact for task names and unit bases. Custom basis names are explicit labels without a configurable conversion registry.

## Storage and deployment

- `production_activity_events` stores phase boundaries for `production_labor_sessions`.
- `production_task_links` relates one original `time_logs.id` to its starting session and permanent employee ID. Keeping this relationship separate allows existing legacy administrator operations to continue.
- `production_task_link_reviews` stores append-only decisions, source snapshots, and confirmed interval allocations.
- `production_output_events` stores increments, target basis confirmations, superseding corrections, and batch snapshots. Permanent calendar identifiers cross the existing database boundary.
- App startup creates the three Phase 5 tables additively. There is no Phase 5 backfill. Phase 3 identity readiness and backups of both the primary and calendar stores are prerequisites for a production rollout.
- Keep the additive tables and event history if application code is rolled back. An older reporting build cannot display the Phase 5 evidence. Restore a consistent backup only under an approved recovery plan.

Published requirements and reviewed quantity relationships supply compatible evidence to [production progress and performance](production-progress-performance.md). Raw output and linked task time remain distinct from confirmed completion.
