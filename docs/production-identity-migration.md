# Production identity migration

Permanent production batch and generated-task UUIDs live in the authoritative
calendar's existing `schedule_days.tasks` JSON. Calendar edits assign identities
server-side. The migration below covers older records and is never run by app
startup or a calendar read. It does not change the schema or historical time logs.

## Review and back up

1. Deploy compatible readers before applying the migration. Schedule a maintenance
   window and suspend calendar writes from every connected app and integration.
   Confirm which database is authoritative. The utility uses the same
   `TURSO_DATABASE_URL` / `TURSO_DATABASE_TOKEN` and optional paired
   `TURSO_CALENDAR_URL` / `TURSO_CALENDAR_TOKEN` as the app, supplied through the
   environment. It does not load the app or read a local `.env` file.
2. With read-only credentials, take a provider backup or export the raw calendar
   rows. When the primary is separate, back it up independently. Calendar
   snapshots may contain operational notes. Store backups privately outside Git.
3. Preview against the authoritative calendar. Review every reported issue and
   the safe batch/task counts. Repeated products can receive separate batch
   UUIDs. Legacy tasks whose only link is a position among same-product siblings
   remain unresolved. Conflicting permanent IDs block all automatic changes to
   the affected day. Unsupported legacy payloads remain untouched.

```sh
umask 077
node scripts/production-identity.js backup > calendar-before.json
node scripts/production-identity.js backup-primary > primary-calendar-before.json
node scripts/production-identity.js preview > identity-preview.json
```

Check that the snapshot and the reviewed preview describe the same calendar
content by comparing the two printed checksums:

```sh
node -e "const m=require('./server/production-identity-migration'); console.log(m.review(require('./calendar-before.json')).checksum, require('./identity-preview.json').checksum)"
```

## Apply and verify

After review and authorization, use write credentials and the exact reviewed
checksum while calendar writes are still suspended:

```sh
node scripts/production-identity.js apply REVIEWED_CHECKSUM
node scripts/production-identity.js preview
```

Apply compares the full authoritative snapshot in one write transaction and
conditionally updates each row against its original payload. A stale preview
or failed update aborts the transaction. A fresh preview after a successful apply
reports zero additional safe changes unless new legacy rows were introduced or
a reviewer resolved an ambiguous link. Do not manually copy IDs from a different
database or rerun a migration against a mirror as if it were authoritative.

The primary mirror receives the exact authoritative payload, including IDs. A
separate mirror is updated only if its original payload matches or the row is
missing. Check the reported `mirrorPending` dates. After verifying there are no
newer primary edits to preserve, reconcile those dates from the authoritative
calendar using the normal calendar reconciliation process. The utility does not
mint IDs on the mirror, and a mirror failure does not undo the authoritative
commit.

## Rollback considerations

Keep the original exports and a post-apply export before resuming writes. Before
any production labor references these IDs, restore only affected calendar rows
from the pre-apply backup and only if their current payload still matches the
post-apply export. Restore or reconcile the mirror after verifying its state.
If someone edited a row after migration, review and merge that row rather than
overwriting it. After labor records depend on these IDs, prefer a forward repair
that retains the UUIDs. Restoring pre-migration JSON at that point would remove
links that later systems depend on.

## Manual acceptance on an isolated copy

- Add two batches of the same product on the same day, save, and inspect the
  calendar response for two different `batch_id` values and distinct
  `batch_task_id` values. Reload the day and edit one quantity.
- Assign a person and hours, reschedule an individual processing task, and
  complete one task. Reorder the batches in Edit Day, then drag one to another
  weekday. Confirm its IDs, checklist, assignments, planned hours, and completed
  dates follow the batch and that prior date offsets behave as before.
- Open Daily Report and complete an individual step and a whole batch. Verify
  that the other same-product batch remains unchanged.
- Preview legacy, duplicate, and unresolved fixtures. Compare backups before and
  after preview. Apply to the fixture and rerun preview. Change a row after
  preview and verify the old checksum is rejected.

## Employee identity in later phases

Phase 4 uses the existing `employee_choices` row ID as the permanent employee
identity and retains previous display names as aliases. Existing
`time_logs.employee` snapshots and name-based calendar assignments remain
readable. Ambiguous legacy links still require review. See
[production tracking](production-tracking.md) and the
[production labor roadmap](production-labor-roadmap.md).

## Calendar authority cutover

This is distinct from the permanent identity backfill described above. In the existing split layout the separate store owns complete calendar JSON and primary is its mirror. In shared-schedule mode primary owns that full JSON and the separate store receives a compatibility projection. The identity CLI detects the cutover marker and routes preview and backup to primary. It rejects legacy apply after cutover because that write path bypasses the publication queue. Any separately authorized post-cutover identity repair needs to record affected shared dates.

### Preview and reviewed apply

Configure `TURSO_DATABASE_URL` and `TURSO_DATABASE_TOKEN` for primary and `TURSO_CALENDAR_URL` and `TURSO_CALENDAR_TOKEN` for the existing separate calendar. Use private, approved settings. This workflow was exercised only with disposable local files.

1. Pause every writer, including the legacy app, while the final preview and apply run. Reconcile pending Phase 11 cook reschedules first. Verify independently recoverable backups of both databases.
2. Run `node scripts/calendar-authority.js preview` and save its output privately. Both stores are read only. The output contains calendar JSON and must stay out of Git.
3. Write a private review JSON with `checksum` from that preview, a `decisions` object mapping every conflicting date to `primary` or `shared`, a `publishFrom` ISO date, and explicit true confirmations for `writersPaused`, `backupsVerified`, and `compatibilityReviewed`. Use the publish cutoff to keep historical shared rows untouched initially. Inspect both original rows and manually reconcile newer checklist or calendar changes before choosing. Remove duplicate permanent IDs under a separately reviewed procedure before applying.
4. On authorization, run `node scripts/calendar-authority.js apply <review.json>`. It rereads both stores and rejects drift, unresolved decisions, pending reschedules, invalid JSON, and duplicate permanent IDs. The primary transaction archives conflicting originals and shared-only imports, preserves chosen full rows, writes the cutover marker, and queues projection differences from the selected date onward. The command does not alter the shared calendar. Retrying the applied reviewed checksum reports a replay.
5. Start the application with `CALENDAR_AUTHORITY=primary` and the same connection pair. The marker prevents silent reverse copying in the revised build. Do not point an older build at the same pair after cutover; older binaries do not recognize this direction guard. The runtime can start while only the shared database is unavailable. Check `/admin/shared-schedule`, then verify the external readers before resuming writers.

### Recovery

Preserve the authority marker, archive, outbox, shared generation fence, primary cook receipts, and legacy receipts when making recovery copies. Application rollback after enabling primary authority needs an authority-aware build. To return to the legacy direction, pause writes, reconcile primary and shared backed-up data with the post-cutover work, and use a separately approved restore or forward repair. Do not restore only primary and replay against a newer shared generation fence. Do not clear markers or revisions as a routine recovery step.
