# Production labor release plan

Preparation only. Phase 12 checkpoint is `024eccf3224f4db65d416a7d249a161d29b42705` on `bulk-inventory-locations`. No Render deployment, Turso operation, or staging provision was performed. Release approval is pending.

## Release candidate and deployed baseline

| Reference | SHA at review |
| --- | --- |
| Local `bulk-inventory-locations` | `024eccf` |
| Local remote-tracking `origin/main` | `f633c7a` |
| Local remote-tracking `origin/bulk-inventory-locations` | `bee23ec` |

Local references were compared without refreshing GitHub. The candidate is eight commits ahead of the locally recorded `origin/main` and 21 ahead of `origin/bulk-inventory-locations`, with zero behind either. The active Render SHA, linked branch and settings remain unverified. An authorized operator should record the active deployment and cross-check the app's `/app-version` response, then compare the exact SHA with the candidate using `git log DEPLOYED_SHA..CANDIDATE_SHA` and `git diff --stat DEPLOYED_SHA CANDIDATE_SHA`. Inspect both sides if histories diverge.

| Change category | Candidate contents |
| --- | --- |
| Manufacturing project relative to local `origin/main` | Permanent identities, timers and evidence, readiness, published profiles/rates and snapshots, cards and workload, availability and capacity, outstanding production and coordinated rescheduling, shared manufacturing progress and performance, and release documentation. The [integration report](production-final-integration-review.md) lists the exact commits. |
| Earlier unrelated tracker changes | The branch also includes Bulk Inventory Locations, separated Received Items, audits, delivery schedules and alerts, and multiple PDF imports. Assess these against the actual deployed SHA. |
| Database and configuration | The project adds guarded primary and authoritative calendar schema and calendar JSON fields. There is no package manifest, lockfile or Render blueprint change relative to local `origin/main`. |

## Build, startup, and configuration

The repository's Render blueprint describes a Node web service on Starter with `npm install` and `npm start`, which invokes `node server.js`. No repository-wide Node version pin was found. The locked PDF and Twilio packages declare Node 20 or later. The test suite uses `node:sqlite` and passed locally on Node 24.13.0 except for the known equipment fixture. Earlier isolated app acceptance used Node 20.20.2. Check the actual Render version and build log and validate a clean build on the chosen supported runtime, preferably an approved Node 24 patch. Verify dependency installation, including the native SQLite dependency. A runtime pin is a separate release decision. [Render Node version settings](https://render.com/docs/node-version)

| Names | Use |
| --- | --- |
| `TURSO_DATABASE_URL`, `TURSO_DATABASE_TOKEN` | Required for production startup. App account needs the intended primary DB permissions for startup and normal operations. |
| `ACCESS_CODE`, `ADMIN_ACCESS_CODE`, `ACCESS_SESSION_SECRET` | Configure distinct production employee and administrator codes and a private signing secret. Runtime fallbacks exist, so explicitly verify these are set. Changing the secret invalidates existing cookies. The shared admin role is the audit identity. |
| `TURSO_CALENDAR_URL`, `TURSO_CALENDAR_TOKEN` | Set both for a separate calendar, or leave both unset for single-database operation. In legacy mode the separate database is authoritative. A reviewed primary cutover changes its role to a shared projection. |
| `CALENDAR_AUTHORITY` | Default or `legacy` retains the old direction. `primary` with a separate pair requires the cutover marker created by the reviewed migration CLI. |
| `NODE_ENV`, `PORT`, `RENDER` | Blueprint sets production mode. Render supplies runtime and port values. Verify actual configuration. |
| `NODE_VERSION`, `RENDER_GIT_COMMIT`, `RENDER_COMMIT`, `SOURCE_VERSION`, `COMMIT_SHA` | Optional runtime pin and platform or custom build metadata. Verify that the displayed build matches the intended SHA. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `ALERT_FROM_EMAIL`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_PHONE` | Existing optional notification settings. Keep production settings private. Unset provider settings in local rehearsal or use isolated test providers and recipients. |
| `ALLOW_LOCAL_SQLITE`, `SQLITE_BACKUP_SOURCE` | Local/offline option and local-to-Turso utility input. Leave local fallback disabled for Render. The upload utility is distinct from cloud backup. |

No Phase 3–12 feature introduces a required environment variable. Startup initializes storage before listening, and an initialization error exits the application. Existing initialization also seeds catalog and employee defaults, reconciles the calendar mirror, and performs existing calendar ID and weekend cleanup. Startup may write even before anyone signs in. Alert checks begin after listening. A successful HTTP build response alone does not test data access, and the repository blueprint does not declare a dedicated readiness probe.

## Database migration inventory

Primary means the application Turso database. A separate authoritative calendar uses the optional paired calendar settings. In split mode, `schedule_days` in primary is also the mirror. Automatic schema creation below uses conditional DDL and can be rerun. Startup steps are individually applied, so an interrupted startup can leave additive objects in place. The release does not require a blanket backfill of timer, employee, output, profile or forecast history.

| Phase and location | Change and existing data | Initialization, transaction, compatibility |
| --- | --- | --- |
| 3 · authoritative calendar and mirror | Permanent `batch_id` and `batch_task_id` in existing `schedule_days.tasks` JSON and task parent links. No SQL table alteration or new index. | Compatible writers assign IDs for new or edited rows. Legacy backfill is an optional, authorized manual operation on safe candidates. Apply is checksum-guarded and atomic on authoritative calendar. Mirror updates are conditional and separate. Repeating a reviewed migration after successful apply yields no further safe changes unless new legacy rows or resolutions are present. Older readers can interpret legacy data, but older writers are unverified for retaining identities and must not edit linked dates during rollback. |
| 4 · primary | Existing `employee_choices.id` becomes the stable identity. New `employee_name_aliases` uses a case-insensitive name key and employee reference. No bulk name rewrite in `time_logs`. | Startup creates missing objects and idempotently seeds defaults. Rename and alias insertion share a transaction. Retirement/reactivation use the existing row. Older employee writers lack alias checks. |
| 4–5 · primary | New `production_labor_sessions` and `production_activity_events`. Open-session uniqueness per employee, date/batch and session-history indexes, and unique activity request IDs. Phase changes are activity events. | Automatic additive startup. Timer transitions and corrections are transactional and revision/request guarded. Older versions can still read legacy timer data. They cannot manage these sessions. |
| 5 · primary | New `production_task_links` keyed by original legacy log, `production_task_link_reviews` with append-only application review, and `production_output_events` with unique request and supersedes keys plus batch lookup index. | Automatic. Opt-in timer creation and its link are written together. Reviews and output corrections use append-only transactions. Older releases can see the original timer row and cannot display new links or output. Legacy edits may invalidate attribution. |
| 6 · primary and calendar | Diagnostics read existing relational data and calendar JSON. | Read-only. No DDL, records modified, or backfill. |
| 7 · primary | New `production_profiles`, `production_profile_versions`, `production_profile_events`. Unique item identity, version and request keys, unique draft index, history indexes, and immutability/audit triggers. | Automatic. Draft edits, approvals and publications use transactions and revision checks. Earlier releases ignore these records. |
| 8 · primary | New `production_forecast_snapshots`. One baseline per permanent batch, unique request/revision/predecessor constraints and immutability triggers. Independent handled, labor, and output definitions use profile version JSON. | Automatic. Snapshot writes are transactional in primary. Split-store calendar reads are not part of a distributed transaction. Later changes can mark a forecast stale. Older versions ignore snapshots. |
| 9 · primary and calendar | Existing profile, forecast, labor and calendar stores supply the card and workload views. | No DDL and no backfill. Calendar writes commit through existing revision protections before a separately retryable forecast save. |
| 10 · primary and calendar reads | Additive `production_availability_events`, `production_capacity_allocations`, and `production_capacity_requests` with dated history, lookup indexes, and revision/request keys. | Conditional startup DDL. No backfill. Availability and allocation changes commit transactionally in primary. Older releases ignore these tables. See [Production capacity planning](production-capacity-planning.md). |
| 11 · primary and authoritative calendar | Additive `production_work_reviews` and `production_checklist_observations`. Reviews preserve effective lifecycle, configured evidence and corrections. | Conditional startup DDL. No historical backfill. Allocation disposition uses the existing revision table in the primary transaction. Checklist observations can fail separately from a committed calendar write. [Work scheduling guide](outstanding-production-scheduling.md) |

| 11 · primary plus authoritative calendar | `production_reschedules` has a per-batch unique pending index and history index. `production_calendar_move_receipts` is keyed by request in the authoritative calendar database. | Startup DDL, no backfill. The authoritative calendar move and receipt share one transaction. Primary journal and allocation revisions finalize separately, and the mirror can require reconciliation. Preserve both tables and avoid replaying an operation with a new request ID. |
| 12 · primary and authoritative calendar JSON | Nullable `production_checklist_observations.employee_id`, additional fields inside existing work review and calendar checklist JSON. | Guarded startup alteration. Existing observations retain unknown attribution. Authoritative checklist writes and primary observations can fail independently. No backfill, and preserve additive fields on rollback. |

In split mode, startup can seed dates found only in primary into the authoritative calendar, then overwrite matching primary mirror payloads from the calendar. This existing reconciliation is multi-step. Review primary-only dates, differing payloads, and weekend rows before first startup or deliberate reconciliation. Treat deployment with changed calendar settings as a separate data move.

### Employee identity review

Compare the active and retired roster with operational ownership. A rename preserves the ID and retains the previous name as an alias. Retirement hides an employee from new selections, and reactivation restores the same row. Review any name retired and recreated before stable identity support, old aliases reserved to another employee, collisions, and unmatched historical names using the admin legacy review. Old `time_logs.employee` and name-based calendar assignments remain readable. Ambiguous historical rows are not automatically merged or reassigned. The shared sign-in code cannot verify who physically entered a selected name. [Production Tracking](production-tracking.md)

## Backup and restore rehearsal

**Authorization required** before exporting, downloading, restoring, creating a recovery resource, or transferring production data. Ask the operator to confirm the Turso organization, database and group names, recovery retention, encryption requirements, recovery owner, writable integrations, and the approval for a temporary write pause. Use private storage outside Git. Keep tokens in provider secrets and out of shell arguments, screenshots, commits, and logs.

1. At the cutover write pause, record the UTC cutoff, deployed SHA, database topology and a manifest. Capture a provider recovery point for each distinct store with the recorded timestamp in its retention window. Use documented point-in-time recovery only as an authorized recovery option. Use local SQLite copies for the restore drill. If agreed, also capture a complete logical export using the version-appropriate CLI. In an authorized protected directory with `umask 077`, the documented example is `turso db shell "<approved-primary-db>" .dump > primary.sql`. For split mode repeat for the authorized calendar DB into `calendar.sql`. A shared-store deployment requires one full database recovery point. [Turso database shell and dumps](https://docs.turso.tech/cli/db/shell) · [Turso point-in-time restore flags](https://docs.turso.tech/cli/db/create)
2. The primary backup covers legacy timers, roster, inventory, and all labor/rate/output/forecast tables present. For separate calendar, capture the whole authoritative calendar database, including all dates, raw payloads and update metadata. Save independent calendar row exports with `node scripts/production-identity.js backup` and, in split mode, `node scripts/production-identity.js backup-primary`; redirect each into a distinct private JSON file. The latter is the primary mirror export and supplements the primary full backup. A row export alone is insufficient to restore all application data.
3. Record file checksums, sizes, capture time, SQLite or CLI version, counts and date bounds for key tables, and raw calendar payload checksums. Compare authoritative/mirror date sets and payloads and record intentional discrepancies. For restore verification, import the logical dump with SQLite's error-on-failure behavior into a separate local SQLite file, run `PRAGMA integrity_check` and `PRAGMA foreign_key_check` where supported, compare schema, table counts, IDs, timestamps and sampled relationships, then smoke-test read access in the isolated local app. Document legacy violations separately. Existence of an export or recovery point alone does not establish recoverability.
4. For a coordinated release, keep writers paused from final backup through approved migration and smoke checks. Use synthetic fixtures for local development. Any rehearsal using a copy of production requires separate authorization, tightly scoped access, encrypted handling, masked identifiers and disconnected notifications, and a retention/disposal plan.

## Calendar identity migration runbook

Use the current [migration guide](production-identity-migration.md). Read-only preview can be reviewed earlier. An authorized apply requires verified compatible readers, confirmed backups, and a write pause covering every app and integration using the calendar. Set the documented primary and optional calendar environment names through the approved secret mechanism. The script reads the process environment directly. When both URLs identify the same store, use the shared topology.

1. Run `node scripts/production-identity.js preview` and capture private JSON. Compare its SHA-256 with the calendar backup by calling the migration module's `review` on that export. Verify expected counts and date range.
2. Review duplicate or invalid permanent IDs and conflicting parent links before proceeding. Such conflicts block the affected day. Review same-product repetitions, ambiguous positional parents or repeated task occurrences, unresolved parents, and unsupported payloads. Safe same-product batches can get distinct IDs while ambiguous child links remain for manual review. Record accepted exceptions. Do not guess ownership.
3. With separate approval to write and with calendar writers paused, run `node scripts/production-identity.js apply REVIEWED_CHECKSUM`. The authoritative transaction rereads the calendar, rejects a changed checksum, and conditionally writes against each original payload. A conflict requires a fresh review. Capture updated-day counts and `mirrorPending`.
4. Run preview again. Validate stable IDs, links, legacy dates, quantities, assignments, checklist history, and repeat same-product rows. Reconcile any mirror discrepancy only after reviewing primary-only or newer changes. Check authoritative and mirror payloads using independent exports. Application startup reconciliation is not a substitute for reviewing conflicts.
5. Resume calendar writes after authorization and smoke tests. Before dependent labor or forecast data exists, selectively restoring calendar rows is possible only when original and post-apply payloads match the review and no new writes would be lost. Once dependent records reference UUIDs, preserve the IDs and prefer a forward repair. Full restore requires separate approval.

## Local rehearsal and controlled acceptance

All planned implementation phases are checkpointed locally. Employees are not currently using the live application. A future authorized release will use the existing Render service and Turso databases. Separate hosted staging resources are outside the approved strategy. Rehearse locally with disposable SQLite, synthetic calendar and timing data, distinct access codes, and disconnected notification providers. Rehearse restores in local isolated files. Use an approved protected logical export for actual restore verification before cutover. Run physical-device acceptance against the isolated app and repeat controlled smoke tests after authorized cutover. Review actual historical coverage after deployment when authorized, and address findings through reviewed changes. Findings that compromise data integrity or essential workflows remain go/no-go issues.

All employees share a production labor pool. Individual assignments remain supported without qualifications or phase restrictions.

### Historical data and performance acceptance

- Reconcile product and task catalogs, aliases, static and generated requirements, product-family pools, and timetable work-date coverage. Sample exact item/task history against valid ended positive-duration and positive-quantity rows with weighted `SUM(duration_seconds) / SUM(quantity)`. Check task-wide and family membership independently, and inspect imported provenance and dates.
- Review missing/incompatible quantity bases, unresolved product and task mappings, repeated shared quantity candidates, employee overlaps, old or possible test records, incomplete timing rows and existing alerts. Each is a review signal. An administrator must decide eligibility and evidence sufficiency. Record decisions without editing raw time logs or automatically approving rates.
- Compare unfiltered and date-filtered coverage, pagination, and CSV on representative full historical volume. Record cold and warm response times, request failures, peak latency with concurrent admins and timer activity, query plans for grouped and overlap queries, and visible calendar navigation/drag after snapshot reads. Set acceptance targets against the local legacy baseline with an operator before signoff. No live coverage or performance claims are available.

### Pilot product configuration

Start with frequently made products with usable exact history, known requirements and confirmed quantity bases. Import diagnostics as a draft, resolve alias and task conflicts, review each suggested requirement and alternative, and confirm the scheduled, task, historical and finished-output bases independently. Counting and Bagging with piece-based rates use every piece handled. Grouping and packaging yield affect finished output independently. Review eligibility and approve a specific rate with provenance and rationale, or enter an explicit manual estimate. Publish only after administrator review. Run the hypothetical preview, then explicitly select an actual pilot batch and save the original forecast. Verify quantity changes preserve the baseline and require a reviewed revision. [Production Requirements](production-requirements.md) · [Forecast guide](production-forecast.md)

### Employee physical-device checklist

Use two real devices with separate sign-ins and representative connectivity. Select an employee and batch, start work with and without a phase, change phase while running and paused, resume and finish, and switch items without duplicating elapsed time. Run two employees on the same batch. Test standalone and opt-in linked Detailed Task Timer, quantity entry and Qty Calculator, refresh and second-device recovery, overnight Central Time work, a forgotten open session, and a product-only unlinked session. Verify a switch during an open detail timer requires review when attribution is ambiguous. Record timestamps, expected recovery behavior and device/browser versions. [Employee quick start](production-tracking-quick-start.md)

### Administrator desktop and physical mobile checklist

- Verify admin and employee access boundaries, calendar day edit and move/reorder, batch and task identities, planned hours, assignments, checklist and completion, production cards, notes, METRC, progress and Daily Report. Exercise Received Items, Bulk Inventory Locations and audits, Ordered Items imports and delivery assignments when included in the verified release delta.
- Review finalized, open, and unlinked labor. Exercise corrections with reasons, overlapping/crossing detailed timing attribution and historical evidence, plus accepted and rejected output and output correction history.
- Review readiness, draft/revise a profile, approve a rate with provenance, and verify publication and readiness statuses. Compare hypothetical preview with no saved record, saved baseline, a stale quantity and an explicit revision. Check that incomplete totals remain unknown and actual labor excludes double counting.
- Verify day/week generated workload, direct-touch expansion and warning links, movement with the same snapshot chain, and failed forecast save after successful calendar save. Retry and confirm there is one permanent batch and one baseline. Verify schedule exceptions, checked bulk changes, overnight availability, unrelated and potentially duplicated legacy hours, stale allocations, and the distinction between scheduled and generated workload. Run a hypothetical scenario and confirm it leaves stored values unchanged. Test an interrupted connection and alert isolation. Record outcomes on desktop and physical mobile.

### Existing equipment inventory failure

The release suite passed **147 of 148** tests. The failing fixture executes an extracted importer in a VM that omits the real module loader. It returns HTTP 400 at the first assertion before parsing its placeholder PDF. The real isolated HTTP route parsed a synthetic WebstaurantStore PDF, mapped its item, received it into a room, and adjusted room stock without changing the original order quantity. Keep the harness defect open for a reviewed test-only correction. Actual vendor layout coverage and an authorized post-deployment smoke test remain acceptance items.

## Authorized production rollout

**Authorization key.** Owner approval is required for production account or data access, maintenance and write changes, backup/export or restore, source publication, deployment, any production write or test record, manual migration, configuration changes and employee rollout. The steps below are instructions for an authorized release, not actions performed in this review.

1. **Authorized production verification.** Record the active Render deployment SHA, linked branch, auto-deploy policy, runtime and last verified rollback build.
2. **Owner decision.** Approve the exact candidate-to-deployed diff and any accompanying inventory or delivery changes.
3. **Authorized production verification.** Confirm which database owns the calendar, mirror behavior, schema permissions and integration ownership. If split mode is in use, require resolution and verification of the checklist/mirror persistence failure before release.
4. **Owner authorizes maintenance.** Pause applicable writes, other calendar writers and new employee activity. Reconcile open sessions and record current activity.
5. **Owner authorizes backups or exports.** Take recoverable primary and authoritative-calendar backups and capture the mirror. Verify restore in isolated files before cutover.
6. **Authorized read-only production operation.** Obtain a current permanent-identity preview against the intended authoritative store and record the checksum.
7. **Owner authorizes corrections.** Resolve duplicate or ambiguous blocking identities. Review a fresh preview after any changes.
8. **Authorized production verification.** Check pinned runtime, clean dependency install, secret names, port, health route, logging, DB roles and provider settings without copying credentials into the report.
9. **Owner authorizes GitHub release procedure.** Review publication target and automatic deployment behavior before moving any upstream reference.
10. **Owner authorizes Render deployment procedure.** Select the exact artifact or SHA, rollback target, maintenance window and operator.
11. **Owner authorizes migrations and deployment.** Apply additive startup changes through the verified candidate. Keep incompatible writers paused. If safe legacy identity backfill is approved, use the exact reviewed checksum and rerun preview on any revision drift.
12. **Authorized production verification.** Compare the authoritative calendar and mirror, primary-only dates, pending receipts and any accepted exceptions.
13. **Authorized production verification.** Verify startup logs, build SHA, readiness checks and guarded role access.
14. **Authorized production verification.** Compare historical row counts, protected samples, timestamps, and identity relationships against the backup manifest.
15. **Authorized post-deployment acceptance.** Run physical-device touch and actual desktop drag on preapproved test records. Verify the application can preserve progress and rollback a failed operation.
16. **Authorized read-only review.** Inspect actual historical timing readiness, attribution coverage and outliers.
17. **Owner approves configuration writes.** Approve initial rates and publish one pilot product profile deliberately.
18. **Owner approves configuration writes.** Configure employee availability and review generated versus scheduled labor.
19. **Owner approves configuration writes.** Confirm checklist links, dependencies, waits, parallel relationships and warning practices.
20. **Authorized pilot operation.** Run a controlled production workflow. Compare baseline, assignments, actual time, progress, variance and equipment receipt smoke results to independent expectations.
21. **Authorized monitoring.** Track errors, timing and cutoff data, mirror and observation gaps, open timers, alert outcomes and performance. Keep the recovery point until the monitoring window closes.
22. **Owner authorizes reopening and training.** Introduce employees after acceptance. Provide the quick start, escalation path and pilot scope.

[Administrator configuration](production-admin-configuration-guide.md) · [Final integration review](production-final-integration-review.md)

## Rollback decisions

| Failure | Response |
| --- | --- |
| Build/startup or additive DDL failure | Keep writes paused, inspect which startup steps committed, verify versions and credentials, and use the last verified deploy artifact or reviewed prior SHA if needed. Conditional DDL can be rerun after diagnosis. Preserve additive objects and any new evidence. |
| Identity apply fails | A failure inside the authoritative transaction should roll that transaction back. Rerun preview, verify source checksum and logs, then review again. A mirror error after authoritative commit is a separate failure. Preserve authored IDs. |
| Mirror inconsistency | Pause calendar writes. Compare the authoritative, mirror, and exported baseline rows. Resolve primary-only dates or newer changes before controlled reconciliation. Never point a client at a stale mirror as if authoritative. |
| Forecast retrieval fails | Preserve stored snapshots and legacy planned hours. Capture failing request details without secrets, verify schema and profile/calendar lookup, and repair or roll back application code if this affects operations. |
| Employee timer fails | Pause new activity as needed, record open sessions and timestamps, preserve both new labor evidence and legacy timer logs, and use the verified previous build only after checking its data compatibility. Do not bulk-close sessions. |
| Progress confirmation or reschedule fails | Pause affected edits, inspect authoritative checkboxes, observations, the move receipt and the primary allocation journal. Retry only the same pending reschedule after reconciling authority and mirror. Preserve history and disable affected writes while investigating. |
| Inventory import fails | Pause the affected import path. Preserve original PDFs, order receipts, quantities, adjustments and alert history. Check representative supplier parsing before replaying any import. |
| Incorrect published profile | Review a new draft version and explicitly revise affected forecasts. Preserve the original profile/forecast evidence. |
| Performance degrades | Compare actual traffic and local rehearsal results, inspect queries and startup operations, and roll back application code if necessary. Preserve data and capture evidence for diagnosis. |

Application rollback is separate from database recovery. Check the Render rollback's effective environment and whether automatic deployment is disabled. Retain new labor, output and forecast tables. Older calendar writers can lose persistent JSON identities, and older employee code can bypass alias checks. During a rollback, restrict incompatible writes or use a compatible recovery build. A database restore to an earlier cutoff can discard subsequent production labor, timer logs, output, forecasts, order receipts and schedule changes. Before any approved restore, export intervening activity, reconcile both stores off production and document whether those writes can be replayed safely. [Render rollback behavior](https://render.com/docs/rollbacks)

## Readiness and release decisions

| Area | Status |
| --- | --- |
| Phase 12 checkpoint and single-store acceptance | Verified locally with one known fixture failure. Physical-device and production verification remain required. |
| Split calendar observation and mirror persistence | Potential release blocker. Confirm topology, then resolve or demonstrate non-applicability with explicit evidence. |
| Render runtime, build, startup, auth, mirror and backup restore | Requires local rehearsal and controlled cutover verification. |
| Legacy calendar conflicts, roster aliases, historical timing bases and pilot rate eligibility | Requires live data review after authorization. |
| Release SHA/scope, calendar topology, downtime, rollback point, any data-export authorization and pilot products | Requires administrator decision. |
| Equipment fixture coverage and real import/receiving | Potential release blocker if local rehearsal and controlled verification cannot establish the actual workflow. |
| Physical device operations, measured full-history performance, recoverable backups and authoritative mirror consistency | Required go/no-go evidence remains outstanding. |

Next decision is whether the observed split-store failure applies to the production topology, alongside review of the active Render SHA and exact release scope. No live cutover is authorized.

Verify the Phase 11 cook rescheduling journal in primary and its receipts in the authoritative calendar. Preserve both tables in backups and rollback. Exercise Friday-to-Monday moves and a split-store retry on disposable data before release. See [Outstanding production and downstream scheduling](outstanding-production-scheduling.md).

## Phase 12 release acceptance

Verify the local Phase 11 checkpoint and review the uncommitted Phase 12 changes before preparing any release. Startup adds optional employee attribution to checklist observations. Keep that column, work review history, and calendar progress metadata when rolling back. No Phase 12 historical data backfill is required. Verify authoritative and primary receipt reconciliation again with two disposable databases. Test shared-code authorization, employee completion, corrections, optional progress, compact production cards, future allocation comparisons and completed performance reporting. Review eligible rate and output evidence before drawing conclusions from variance. Physical iOS and desktop native drag acceptance, real-volume performance, backups and restore rehearsal remain coordinated release gates. [Calculation and workflow details](production-progress-performance.md)

## Shared schedule architecture review

The opt-in primary-authority path avoids the former primary-mirror collision during a checklist update. A primary transaction writes the authoritative calendar, checklist observation, and any compatibility publication revision. An authorized cook move also commits both calendar dates, its receipt, and allocation changes in a primary transaction after the existing review journal is prepared. Timers, approximate progress, forecasts, availability and allocations independently edited in primary do not publish schedule changes.

The shared database preserves the existing `schedule_days(schedule_date,tasks,updated_at)` contract and both brand batch arrays with the same date and quantity formats. Two local external planning readers also display completion based on checklist fields. Velocity Tracker reads ordinary calendar events, tasks, and test pickups. Retain these observed compatibility fields while limiting new publication to the projection. Legacy opaque fields already on a shared day are kept. Older rows are not pruned. Deployed consumer versions, other integrations, and external credentials remain unverified.

The outbox keeps dirty dates and per-date generation counters in primary. The worker attempts flushes about every 2.5 seconds. A multi-date cook publication is one shared transaction with a generation fence; stale generations cannot replace newer ones. Failed publishes remain pending across restarts, and a protected status route exposes affected dates. Shared DB failure never rolls back a committed primary write. Review the [authority migration and recovery instructions](production-identity-migration.md#calendar-authority-cutover) before opting in. Do not deploy by simply toggling the environment variable against unreviewed data.

## Primary-authority release sequence

This sequence supersedes the legacy split-calendar rollout above when activating primary authority. Run the scripts from the reviewed candidate checkout. Supply the four Turso variables through an approved secret mechanism. Keep credential values and private exports out of shell history, shared logs, and Git.

1. **Authorize read-only verification.** Record the active Render deploy SHA, connected branch, auto-deploy policy, and candidate delta using `git log DEPLOYED_SHA..CANDIDATE_SHA` and `git diff --stat DEPLOYED_SHA CANDIDATE_SHA`. Cross-check the running app's `GET /app-version` if exposed. Verify which database is primary, which is shared, and that the configured connections are distinct. Identify every shared writer and verify actual deployed consumer SHAs and their calendar contract. Stop if scope, ownership, or a writer is unresolved.
2. **Authorize maintenance and full backups.** Keep the existing service available only as permitted by the write freeze. Pause all writers before final preview, including legacy app startup jobs, automated deployments and other shared writers. Verify a restorable backup for each database, including availability of schema and history. The calendar JSON exports below supplement those backups. They cover only `schedule_days`. The repo's SQLite-to-Turso upload script is not a production backup command.
3. **Review the pre-cutover records.** Using the candidate scripts while writers are paused, capture the identity and authority previews. Check for duplicate permanent IDs, invalid JSON, primary-only/shared-only dates, conflicting complete day payloads, and pending cook reschedules. Reconcile pending moves before authority changes. Review conflict choices against both stores, including checklist and audit history.
4. **Separately authorize any identity apply.** If needed, apply the reviewed identity checksum against the legacy authority **before** applying the authority migration. Use both configured connections in split legacy mode. Check `mirrorPending` and reconcile it before proceeding. Block on unresolved duplicate IDs. This step is optional if no eligible backfill is approved. The candidate identity script blocks legacy apply after cutover.
5. **Authorize cutover.** Generate a fresh authority preview after any identity or calendar write. In the private review JSON choose `primary` or `shared` for each conflicting ISO date. Record the reviewed publication start date and explicit backup, compatibility and write-freeze attestations. Apply with the candidate CLI. Pause if checksums drift, choices are missing, publication history belongs to another authority, or the CLI cannot confirm commit. Preserve the writer freeze.
6. **Authorize deployment and activation.** Deploy the exact candidate with `CALENDAR_AUTHORITY=primary` on its **first startup after apply**, using the same database pair. A candidate artifact can be built earlier without starting legacy reconciliation against production. Do not start an old or legacy-mode build once the primary cutover marker exists. The primary transaction performed by the CLI authorizes the data direction. The app then starts the publisher and handles additive startup checks.
7. **Verify before reopening.** Confirm the candidate SHA and authenticated admin status, wait for the publication queue to drain, and compare published projections for reviewed dates. Verify historical rows and audit data against the pre-cutover exports and backups. Spot-check equivalent scheduled batches, quantities, checklists, events, tasks and pickups in the connected readers. Stop if publication remains pending, a required reader is incompatible, or historical records appear missing.
8. **Authorize controlled writes.** Run physical-device acceptance and a controlled scheduling, checklist and progress probe, including shared publication of both dates of a move. Recheck the status endpoint and consumers. Approve and configure one pilot product and its availability, requirements and checklist relationships. Reopen ordinary writes and introduce employees only after acceptance.

### Implemented commands

Run in the release checkout with the authorized database pair already configured. Use private paths for data exports.

```sh
node scripts/production-identity.js backup-primary > primary-calendar.json
node scripts/production-identity.js backup > legacy-authoritative-calendar.json
node scripts/production-identity.js preview > identity-preview.json
node scripts/production-identity.js apply REVIEWED_IDENTITY_CHECKSUM
node scripts/production-identity.js preview > identity-after.json

node scripts/calendar-authority.js preview > authority-preview.json
node scripts/calendar-authority.js apply authority-review.json
node scripts/calendar-authority.js preview > authority-after.json
node scripts/production-identity.js preview > primary-identity-after.json
```

The identity apply command is conditional and runs only before cutover. Before cutover, `backup` exports legacy authority. After cutover, the candidate identity CLI routes `backup` and `preview` to primary, and rejects `apply`. The authority preview intentionally compares full rows. After cutover it can report conflicts caused by the expected difference between primary full JSON and shared projections. Do not feed post-cutover differences into another apply.

Inspect `authority-preview.json` for `rows` with status `conflict`. Each contains `date`, `primary` and `shared` payloads. A privately saved review file has this shape. Include only actual conflicting dates in `decisions`, or use an empty object when none exist.

```json
{
  "checksum": "CHECKSUM_FROM_AUTHORITY_PREVIEW",
  "decisions": {
    "2027-01-04": "shared"
  },
  "publishFrom": "2027-01-04",
  "writersPaused": true,
  "backupsVerified": true,
  "compatibilityReviewed": true
}
```

Check an authorized admin session's `GET /admin/shared-schedule` by opening that path on the running app. In primary mode the response includes `stale` and `pendingDates`; a drained queue is `{"stale":false,"pendingDates":[]}`. Outside shared-schedule mode the result is `{"enabled":false}`. There is no manual retry CLI or HTTP mutation. The running candidate retries approximately every 2.5 seconds and on startup. When access is restored, allow the worker to retry the existing queue. Preserve it during restarts.

Use the read-only authority preview for a consistency check. Compare each expected published day's primary and shared `tasks` through the same projection function the app publishes. This checkout command verifies reviewer-selected ISO dates from the saved export and exits nonzero on missing rows or projection mismatches.

```sh
node -e '
const {readFileSync}=require("node:fs");
const {projection}=require("./server/shared-calendar");
const [file, ...dates]=process.argv.slice(1);
if (!dates.length) throw new Error("List dates expected to match after publication.");
const rows=JSON.parse(readFileSync(file,"utf8")).rows;
for (const date of dates) {
  const row=rows.find(entry=>entry.date===date);
  const match=Boolean(row?.primary && row.shared &&
    projection(row.primary.tasks)===projection(row.shared.tasks));
  console.log(date,match?"projection matches":"missing row or projection differs");
  if (!match) process.exitCode=1;
}' authority-after.json EXPECTED_PUBLISHED_ISO_DATE
```

Do not demand equality of raw full JSON or intentionally unpublished historical dates. A drained queue by itself cannot establish that an external writer has not changed an already published row.

### Recovery after this cutover

| Condition | Authorized recovery order |
| --- | --- |
| Startup fails | Keep writers paused. Confirm candidate SHA, `CALENDAR_AUTHORITY=primary`, the matching connection pair, marker, startup logs and additive schema. If apply was not committed, resolve prerequisites first. If it was committed, fix forward or deploy an authority-aware recovery build with the same direction. |
| Authority apply fails or status is uncertain | Keep writers paused. Inspect marker, archive and outbox read-only. If already applied, retry the exact original review file to confirm replay. If uncommitted, obtain a fresh preview after repairs and approve a fresh review. Do not delete the marker or bypass a mismatched checksum. |
| Conflicting dates or duplicate identities | Review both originals and audit history. Record exact per-date decisions for conflicts. Repair duplicate identities and reconcile pending moves through separately approved operations. Regenerate previews after any write. |
| Shared publication fails | Keep the primary calendar and outbox intact. Record pending dates, inspect logs and credentials or permissions, and restore the same shared target. Let the existing worker retry and verify the queue and projected dates. A generation or authority mismatch requires a maintenance review of both stores. Do not reset counters or hand-edit the projection to clear pending status. |
| External reader is incompatible | Hold rollout. Capture the reader SHA, failing dates, projected fields and fallback requirements. Preserve both databases. Review a compatibility correction or an authority-aware application recovery. Reverse authority only after reconciling newer primary changes into a verified recovery plan. |
| Progress persistence fails | Pause affected edits. Check the primary checkbox, checklist observation, source attribution, and request outcome. A transactional failure in the new mode should leave both primary records unchanged. Reload the current revision before retry. Treat a shared pending flag separately from the primary progress result. Preserve records and investigate any mismatch before manual repair. |

An application rollback changes executable code while preserving the primary authority marker, history, outbox and shared generation fence. Restoring databases changes data and can discard newer manufacturing or inventory activity. Require independent approval, export and reconcile newer writes, and restore both stores and their matching publication state from a verified recovery point. Never repoint a legacy writer at a stale shared projection.

## Security-remediated candidate acceptance

Use the final SMTP successor to the security checkpoint `801aae47ee2f71ea5af95fda58a674929fce63d1`. Clean installation, startup and all 154 tests including the 16 calculation fixtures passed on Debian 12 linux/amd64 and Node 24.14.1. Mock SMTP verified existing alert and digest behavior with Nodemailer 10.6.7. Both audits dropped from 11 to 10 entries and no longer report Nodemailer. **Record administrator acceptance of the remaining SQLite installation-chain risks before deployment.** See the [security verification and mitigation details](pre-release-dependency-security.md).

Use HTTP maintenance mode to close public traffic, then suspend or stop every writing process and keep old instances down before final backups, preview, and apply. Account for workers, private routes and manual database clients. Resume only the approved candidate with `CALENDAR_AUTHORITY=primary` after the reviewed migration commits. Verify startup and shared publication before reopening ordinary writes.
