# Manufacturing Tracker production labor roadmap

## Objectives

Estimate labor for each scheduled production batch, with separate cooking, processing, and packaging requirements. Use eligible historical timing data and identify missing inputs. Compare required labor with available employee man-hours. Schedule downstream work independently, identify outstanding production, and estimate remaining labor from confirmed manufacturing milestones, reported progress, and compatible output evidence. Compare estimated labor with recorded production labor.

## Completed investigations and implementation

The initial application audit traced production cards, scheduled cooks, generated tasks, historical Task Timer records, existing average rates, and the calendar's projected-time display. The project has not validated the coverage or suitability of live historical timing data. Legacy projections remain available alongside the saved forecast and progress views.

| Phase | Implementation |
| --- | --- |
| 3 | Permanent batch and generated-task UUIDs in calendar JSON. Identity-aware calendar edits, moves, checklist updates, and Daily Report views preserve relationships. A reviewable migration for older entries uses a preview checksum, conditional writes, and mirror reconciliation. See [production identity migration](production-identity-migration.md). |
| 4 | Permanent employee IDs with display-name aliases. Production Tracking records server-authoritative start, pause, resume, finish, and switch activity. Administrative reports show actual production time, open or unlinked work, and corrections. See [production tracking](production-tracking.md). |
| 5 | Optional phase boundaries, opt-in Detailed Task Timer attribution and review, actual output with explicit quantity bases, and production card progress and correction history. See [production evidence](production-evidence.md). |
| 6 | Admin-only, read-only Production Data Readiness diagnostics for requirement sources, exact and candidate timing coverage, quantity bases, and review flags. Includes search, filtering, a prioritized worklist, and CSV export. Verified on isolated fixtures. Live coverage and performance remain unverified. See [Production Data Readiness](production-data-readiness.md). |
| 7 | Configurable versioned production profiles, independently confirmed quantity bases and conversions, and requirement-specific rate approvals. Drafts reuse Phase 6 evidence. Published versions retain approved numerical rate and evidence snapshots, and may explicitly have forecast gaps. See [Production Requirements](production-requirements.md). |
| 8 | Added a unified, version-specific forecast calculator, phase totals, and an admin preview. Administrators can explicitly save original and revised estimates for permanent batches from the authoritative calendar. Counting and Bagging use individual pieces handled for labor, independently of finished output and packaging. See [Production labor forecast preview](production-forecast.md). |
| 9 | Integrated saved and current forecasts into the admin calendar, focused production cards, and Daily Report. Scheduling can explicitly save an initial forecast after the calendar save. Daily and weekly generated workload aggregates and separate actual labor are available. See [Production card forecasts](production-card-forecasts.md). |
| 10 | Added effective-dated employee availability, date exceptions, shared-pool daily and weekly capacity, explicit forecast work-date allocations, and read-only scenarios. See [Production capacity planning](production-capacity-planning.md). |
| 11 | Added outstanding work, independent allocations, completion evidence, coordinated cook rescheduling, and employee-facing work. See [Outstanding production and scheduling](outstanding-production-scheduling.md). |
| 12 | Added employee-confirmed milestones, shared manufacturing progress and remaining-labor calculations, and performance reporting. See [Production progress and performance](production-progress-performance.md). |

## Data relationships

| Record | Role and relationship |
| --- | --- |
| `batch_id` | Permanent UUID in authoritative `schedule_days.tasks` JSON. Identifies the same production batch across calendar dates and reorderings. |
| `batch_task_id` | Permanent UUID on a generated calendar task. Its `batch_id` identifies the parent batch. Legacy keys and name fields remain readable. |
| `employee_choices` and `employee_name_aliases` | Employee row ID survives display-name edits and inactivation. Aliases retain prior names. Legacy calendar assignments and timer snapshots remain readable. |
| `time_logs` | Original Detailed Task Timer record with employee display name, item and task identifiers, timestamps, duration, and quantity. Existing timer lifecycle, Qty Calculator, edits, historical reports, and rates continue to use this record. |
| `production_labor_sessions` | Production interval for a permanent employee and product, with optional permanent batch association, state, pause accounting, and revision. |
| `production_activity_events` | Server-timestamped production timer actions, switches, phase boundaries, and correction history. |
| `production_task_links` | Links a single legacy log to the permanent employee and original production session when explicitly selected at start. |
| `production_task_link_reviews` | Append-only decisions and snapshots of the underlying records. Reviewed intervals can carry a batch task association where verified. |
| `production_output_events` | Independent accepted and rejected increments, plan basis confirmations, and superseding corrections. References the permanent batch and optionally a task, or records a phase. Stores original snapshots, quantity basis, actor, and timestamps. |

## Accounting rules

- Production person-hours come from eligible finalized production sessions. Phase intervals partition that time and exclude pauses. Reports clip eligible production time by Central Time workday. Open sessions and pending corrections remain visible for review. Product-only labor remains distinguishable from batch-linked labor.
- Attributed detailed labor is a subset of production labor. Standalone timers are reported separately. A reviewed timer may span eligible disjoint production intervals, with its original quantity kept on its single task log. Reviews preserve their prior decisions and can become stale after source edits.
- Production output is recorded independently of employee sessions. Two employees can contribute labor to one batch while a single output increment represents their combined result. Identical retries use the same request ID. Separately submitted similar entries can require review. Corrections preserve original events.
- Remaining quantity uses the current confirmed batch target and accepted whole-batch output in the same basis. Incompatible bases and task- or phase-scoped quantities are reported separately. Output and checklist completion remain independently recorded.
- **Missing labor estimates must never be treated as zero. Elapsed labor must never be treated as proof of completed production quantities. Production-level labor records cannot automatically establish detailed task rates.**

## Known limitations and outstanding decisions

- Live historical timing coverage and unit consistency are unverified. Historical quantity bases and conversions need approval, and product and task mappings need reconciliation.
- Ambiguous legacy production links and historical employee names require human review. Historical rate eligibility, minimum evidence, and approval rules remain unresolved.
- Shared admin access identifies administrative actions by role. Forgotten or abandoned production sessions require review, and the app does not infer a shift end.
- Physical mobile acceptance is pending. Isolated Chrome acceptance with an emulated iPhone verified phase changes, recovery in a second browser session, linked timer quantity submission, switch review visibility, and saved output after reload.
- The final integrated checkpoint suite passed 147 of 148 tests. The equipment inventory import test predates this project and returns HTTP 400 where the test expects 201.
- Live migration and deployment are pending. Before an authorized rollout, identify and back up the authoritative calendar and primary stores, verify compatible readers, review the Phase 3 migration preview, and reconcile the mirror as described in the migration guide. Phase 4 and 5 tables are additive on startup. Keep history and permanent IDs if application code is rolled back, and prefer a forward repair once records reference those IDs.

## Completed implementation sequence

1. Historical Data Coverage and Production Data Readiness dashboard. Completed in Phase 6.
2. Configurable and versioned production task requirements. Completed in Phase 7.
3. Approved historical rates, quantity bases, and quantity conversions. Configuration and approval workflows completed in Phase 7. Live review and approval remain pending.
4. Unified server-side labor estimation engine. Completed with version-specific previews, permanent calendar batch lookup, and immutable forecast snapshots. Production cards use saved forecasts.
5. Production card labor requirement displays. Completed in Phase 9, including calendar workload visibility.
6. Employee availability and labor capacity planning. Implemented locally in Phase 10.
7. Outstanding production and independent downstream scheduling. Implemented locally in Phase 11, including permanent-batch cook rescheduling, working-day offsets, capacity review, allocation history, and recoverable calendar and allocation saves.
8. **Phase 12 — Labor-Based Expected Progress, Confirmed Manufacturing Milestones, Estimated Remaining Labor, and Performance Variance Reporting.** Implemented locally. Compare recorded batch person-hours to approved milestones only when an operational sequence is confirmed. Track confirmed completion independently, with optional approximate progress and compatible quantity evidence. Keep calendar delay, potential labor overrun, and uncertainty distinct. Account for fixed setup, occurrences and rework before estimating remaining labor. See [Production progress and performance](production-progress-performance.md) for the local calculation and workboard display.


## Release preparation

The Phase 12 checkpoint is `024eccf3224f4db65d416a7d249a161d29b42705`. The [final integration review](production-final-integration-review.md) records the integrated workflow and locally verified equipment import. Split-store checklist and mirror persistence reproduced a lock failure in the local adapter. Release approval depends on the deployed topology and resolution or a verified non-applicability decision, active Render SHA, backup recovery and physical-device acceptance.

Follow the [production labor release plan](production-labor-release-plan.md) and the [employee quick start](production-tracking-quick-start.md) during acceptance. Employees form a shared labor pool with individual assignments and no skill restrictions. Use the existing Render service and Turso databases only after separate authorization.

## Standing operational preservation requirements

Ordered Items, single and multiple invoice uploads and PDF imports, inventory intake, Received Items & Storage, Bulk Inventory Locations, Current Packages, Delivery Assignments, the Shooters pH Calculator, and the Quantity Calculator are essential operational workflows. Preserve their existing admin and employee access, authentication, permissions, database relationships, endpoints, calculations, fields, editing, imports, exports, printing, search, reporting, and history. Keep them directly accessible on desktop and mobile in each remaining redesign stage and through release verification.

The Shooters pH Calculator and Quantity Calculator require numerical equivalence with the pre-redesign release. Preserve formulas, operation order, ingredients, conversion factors, inputs, units, defaults, saved preferences where applicable, validation, rounding, result presentation, permissions, and resets. Report discrepancies and obtain separate approval before changing manufacturing formulas.

Inventory & Logistics Modernization remains a separate project. Verify representative transactions as well as navigation, and complete the broader purchase, invoice matching, intake, receiving, storage, movement, package, delivery, printing, and reporting flows in Stage 6. Keep live data out of synthetic fixtures. Repeat the calculator equivalence and core operational checks before release.

The Stage 4 Operations Overview uses the capacity, workboard, progress, labor, and publication read models. It makes independent requests on entry and explicit refresh and does not poll. Its responses are one operational day plus bounded examples and aggregate workboard counts. Existing capacity and workboard internals still read broader planning history to resolve allocations and historical evidence. Measure those calls against representative data sizes during Stage 6.
