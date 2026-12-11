# Production labor release plan

Preparation only. Phase 9 checkpoint is `b6ee62d542b991a2d811697d215a41325f3f9ac4` on `bulk-inventory-locations`. No Render deployment, Turso operation, or staging provision was performed. Release approval is pending.

## Release candidate and deployed baseline

| Reference | SHA at review |
| --- | --- |
| Local `bulk-inventory-locations` | `b6ee62d` |
| Local `main` | `d196808` |
| GitHub `main` and default branch | `f633c7a` |
| GitHub `bulk-inventory-locations` | `bee23ec` |

GitHub refs were checked read-only. The candidate is four commits ahead of GitHub `main` and 17 ahead of GitHub `bulk-inventory-locations`. The active Render SHA, linked branch, and deployment settings remain unverified. An authorized operator should record the active Deploys entry and cross-check the app's `/app-version` response, then compare the exact SHA and candidate with `git log DEPLOYED_SHA..CANDIDATE_SHA` and `git diff --stat DEPLOYED_SHA CANDIDATE_SHA`. Confirm the deployed ref is available locally and inspect both sides if histories diverge. A GitHub ref or an earlier instruction to deploy is insufficient evidence. [Render Deploys](https://render.com/docs/deploys)

| Change category | Candidate contents |
| --- | --- |
| Production labor relative to GitHub `main` | `d974036` permanent batch/task/employee identity, labor, attribution and output. `7c8c992` diagnostics. `f02953a` profiles, rate approval, forecasting and snapshots. `b6ee62d` calendar cards and workload. Includes intended calendar, employee, Daily Report and checklist integration. |
| Inventory relative to GitHub `main` | No additional independent inventory change in the four-commit delta. The candidate still contains the earlier Bulk Inventory Locations, separation from Received Items, catalog import, audits, and save-retry work. These become deployment changes if the active Render SHA predates them. |
| Other tracker changes relative to earlier refs | The branch includes activity alert groups, delivery assignments with grouped day views and next-day alerts, and multi-PDF Ordered Items import. Include these in the change review if they are absent from the active deploy. |
| Unrelated or unintended changes | The Phase 9 staged review found only the intended 17 files. There is no known unrelated change in the four production-project commits. Reassess the full delta when the active SHA is verified. |
| Database and configuration | The four commits add primary tables, indexes and triggers, plus versioned IDs in calendar JSON. There is no change to `render.yaml`, `package.json`, `package-lock.json`, `db.js`, or environment templates relative to GitHub `main`. Older branch deltas can include inventory, delivery and alert storage. |

## Build, startup, and configuration

The repository's Render blueprint describes a Node web service on Starter with `npm install` and `npm start`, which invokes `node server.js`. No repository-wide Node version pin was found. The locked PDF and Twilio packages declare Node 20 or later. The test suite uses `node:sqlite` and passed locally on Node 24.13.0 except for the known equipment fixture. Earlier isolated app acceptance used Node 20.20.2. Check the actual Render version and build log and validate a clean build on the chosen supported runtime, preferably an approved Node 24 patch. Verify dependency installation, including the native SQLite dependency. A runtime pin is a separate release decision. [Render Node version settings](https://render.com/docs/node-version)

| Names | Use |
| --- | --- |
| `TURSO_DATABASE_URL`, `TURSO_DATABASE_TOKEN` | Required for production startup. App account needs the intended primary DB permissions for startup and normal operations. |
| `ACCESS_CODE`, `ADMIN_ACCESS_CODE`, `ACCESS_SESSION_SECRET` | Configure distinct production employee and administrator codes and a private signing secret. Runtime fallbacks exist, so explicitly verify these are set. Changing the secret invalidates existing cookies. The shared admin role is the audit identity. |
| `TURSO_CALENDAR_URL`, `TURSO_CALENDAR_TOKEN` | Set both for a separate authoritative calendar, or neither when primary owns the calendar. A partial pair fails startup. Keep the existing topology for this release unless changed in a separately reviewed operation. |
| `NODE_ENV`, `PORT`, `RENDER` | Blueprint sets production mode. Render supplies runtime and port values. Verify actual configuration. |
| `NODE_VERSION`, `RENDER_GIT_COMMIT`, `RENDER_COMMIT`, `SOURCE_VERSION`, `COMMIT_SHA` | Optional runtime pin and platform or custom build metadata. Verify that the displayed build matches the intended SHA. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `ALERT_FROM_EMAIL`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_PHONE` | Existing optional notification settings. Keep production settings private. Unset provider settings in local rehearsal or use isolated test providers and recipients. |
| `ALLOW_LOCAL_SQLITE`, `SQLITE_BACKUP_SOURCE` | Local/offline option and local-to-Turso utility input. Leave local fallback disabled for Render. The upload utility is distinct from cloud backup. |

No Phase 3–11 feature introduces a required environment variable. Startup initializes storage before listening, and an initialization error exits the application. Existing initialization also seeds catalog and employee defaults, reconciles the calendar mirror, and performs existing calendar ID and weekend cleanup. Startup may write even before anyone signs in. Alert checks begin after listening. A successful HTTP build response alone does not test data access, and the repository blueprint does not declare a dedicated readiness probe.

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
| 11 · primary and calendar reads | Additive `production_work_reviews` and `production_checklist_observations`. Reviews preserve effective lifecycle, configured evidence and corrections. | Conditional startup DDL. No historical backfill. Allocation disposition uses the existing revision table in the primary transaction. Checklist observations can fail separately from a committed calendar write. [Work scheduling guide](outstanding-production-scheduling.md) |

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

Continue development locally through the remaining phases. Employees are not currently using the live application. A future authorized release will use the existing Render service and Turso databases. Separate hosted staging resources are outside the approved strategy. Rehearse locally with disposable SQLite, synthetic calendar and timing data, distinct access codes, and disconnected notification providers. Rehearse restores in local isolated files. Use an approved protected logical export for actual restore verification before cutover. Run physical-device acceptance against the isolated app and repeat controlled smoke tests after authorized cutover. Review actual historical coverage after deployment when authorized, and address findings through reviewed changes. Findings that compromise data integrity or essential workflows remain go/no-go issues.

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

The release run passed **109 of 110** tests. The pre-existing equipment inventory import fixture expects HTTP 201 and receives 400. A local read-only harness diagnostic captured `Could not read this order PDF: require is not defined`. The test evaluates the importer in a restricted VM that omits `require`, while the real server module supplies it. This identifies a fixture defect at the first assertion. It leaves the end-to-end import, mapping, receiving and room-adjustment path unverified by that test. A real import failure could prevent orders from reaching the mapping and receiving workflow or leave room quantities unverified. Require a representative vendor PDF import through the actual isolated local HTTP route and repeat a controlled post-deployment smoke check and verification of the map, receive, and adjustment sequence. Treat any reproduced app failure as a release blocker pending owner review. No inventory implementation or fixture was changed.

## Authorized production rollout

1. **Owner authorizes release scope.** Record the active Render service, SHA, linked branch, auto-deploy policy, runtime, health settings, DB identities and rollback target. Review the full delta to the exact SHA and approve any inventory or delivery changes.
2. **Owner reviews isolated local rehearsal results.** Run the candidate locally and complete the schema, restore, performance, desktop/mobile and real equipment import checks. Record owners, evidence, accepted exceptions, and explicit go/no-go criteria.
3. **Owner authorizes a maintenance window, write pause and production backups.** Pause all calendar writers and other production writes needed for a consistent cutover. Confirm recoverable primary/calendar backups and mirror exports. Capture open timers and synchronize handling with employees.
4. **Owner authorizes publication/deployment.** Confirm auto-deploy behavior before exposing the candidate SHA upstream. Start the reviewed build using unchanged verified database topology. Startup applies additive schema and existing maintenance. Verify actual build SHA, initialization logs, and endpoint behavior before allowing writes. Keep older calendar writers paused. [Render deployment behavior](https://render.com/docs/deploys)
5. **Owner authorizes any historical identity apply.** With compatible readers and backups verified, run the reviewed checksum-guarded sequence. Check calendar identities, primary mirror, and accepted exceptions. Do not restore a backup just because a conflict is visible.
6. Run administrative and employee smoke tests on approved test records or use read-only checks where writes remain paused. Confirm existing timers/calendar, inventory if in scope, and new labor features. Reopen writes only on approved results.
7. Review historical readiness and approve the first profiles and forecasts deliberately. Monitor startup errors, integrity and mirror discrepancies, timer connectivity and unexplained open sessions, alert delivery, forecast failures, and latency. Keep rollback ownership and recovery points until the monitoring window closes.

## Rollback decisions

| Failure | Response |
| --- | --- |
| Build/startup or additive DDL failure | Keep writes paused, inspect which startup steps committed, verify versions and credentials, and use the last verified deploy artifact or reviewed prior SHA if needed. Conditional DDL can be rerun after diagnosis. Preserve additive objects and any new evidence. |
| Identity apply fails | A failure inside the authoritative transaction should roll that transaction back. Rerun preview, verify source checksum and logs, then review again. A mirror error after authoritative commit is a separate failure. Preserve authored IDs. |
| Mirror inconsistency | Pause calendar writes. Compare the authoritative, mirror, and exported baseline rows. Resolve primary-only dates or newer changes before controlled reconciliation. Never point a client at a stale mirror as if authoritative. |
| Forecast retrieval fails | Preserve stored snapshots and legacy planned hours. Capture failing request details without secrets, verify schema and profile/calendar lookup, and repair or roll back application code if this affects operations. |
| Employee timer fails | Pause new activity as needed, record open sessions and timestamps, preserve both new labor evidence and legacy timer logs, and use the verified previous build only after checking its data compatibility. Do not bulk-close sessions. |
| Incorrect published profile | Review a new draft version and explicitly revise affected forecasts. Preserve the original profile/forecast evidence. |
| Performance degrades | Compare actual traffic and local rehearsal results, inspect queries and startup operations, and roll back application code if necessary. Preserve data and capture evidence for diagnosis. |

Application rollback is separate from database recovery. Check the Render rollback's effective environment and whether automatic deployment is disabled. Retain new labor, output and forecast tables. Older calendar writers can lose persistent JSON identities, and older employee code can bypass alias checks. During a rollback, restrict incompatible writes or use a compatible recovery build. A database restore to an earlier cutoff can discard subsequent production labor, timer logs, output, forecasts, order receipts and schedule changes. Before any approved restore, export intervening activity, reconcile both stores off production and document whether those writes can be replayed safely. [Render rollback behavior](https://render.com/docs/rollbacks)

## Readiness and release decisions

| Area | Status |
| --- | --- |
| Phase 9 checkpoint, isolated automated tests, prior browser workflow | Ready based on local verification. Device-emulated results do not replace physical-device acceptance. |
| Render runtime, build, startup, auth, mirror and backup restore | Requires local rehearsal and controlled cutover verification. |
| Legacy calendar conflicts, roster aliases, historical timing bases and pilot rate eligibility | Requires live data review after authorization. |
| Release SHA/scope, calendar topology, downtime, rollback point, any data-export authorization and pilot products | Requires administrator decision. |
| Equipment fixture coverage and real import/receiving | Potential release blocker if local rehearsal and controlled verification cannot establish the actual workflow. |
| Physical device operations, measured full-history performance, recoverable backups and authoritative mirror consistency | Required go/no-go evidence remains outstanding. |

Next authorized step is a release-owner review of the active Render SHA and scope, then local rehearsal and separately authorized cutover. Employee availability and capacity planning proceed locally before deployment.

Verify the Phase 11 cook rescheduling journal in primary and its receipts in the authoritative calendar. Preserve both tables in backups and rollback. Exercise Friday-to-Monday moves and a split-store retry on disposable data before release. See [Outstanding production and downstream scheduling](outstanding-production-scheduling.md).

## Phase 12 release acceptance

Verify the local Phase 11 checkpoint and review the uncommitted Phase 12 changes before preparing any release. Startup adds optional employee attribution to checklist observations. Keep that column, work review history, and calendar progress metadata when rolling back. No Phase 12 historical data backfill is required. Verify authoritative and primary receipt reconciliation again with two disposable databases. Test shared-code authorization, employee completion, corrections, optional progress, compact production cards, future allocation comparisons and completed performance reporting. Review eligible rate and output evidence before drawing conclusions from variance. Physical iOS and desktop native drag acceptance, real-volume performance, backups and restore rehearsal remain coordinated release gates. [Calculation and workflow details](production-progress-performance.md)
