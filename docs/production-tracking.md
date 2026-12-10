# Production Tracking rollout and acceptance

Phase 4 extends the existing employee roster and adds separate production labor
storage. It requires Phase 3 calendar identities to link a production session
to a batch. It supplies no labor forecasting or capacity calculations.

## Storage and compatibility

- `employee_choices.id` is permanent. A rename updates the existing row and
  reserves its former name in `employee_name_aliases`. Retire and Reactivate
  target a specific roster row. An add or rename cannot claim a retired identity
  or another employee's former name. Pre-Phase-4 rows are never merged.
- `production_labor_sessions` uses UUIDs and stores roster and item IDs, the
  employee and item names at start, an optional Phase 3 batch UUID and snapshot,
  optional phase, UTC start and finish timestamps, accumulated active and paused
  milliseconds, source, status, revision, notes and review status.
- `production_activity_events` records the old session and, on a switch, the
  next session, with effective and recorded UTC times and a unique request ID.
  Pauses and resumes are retained as events so reports can clip active labor
  accurately at Central Time date boundaries. Correction events retain the
  previous and proposed values. The current shared admin authentication records
  corrections under the admin role, without an individually verified actor.
- A partial unique index enforces one running or paused session per employee.
  Start, pause, resume, finish and switch use server time. Switch closes and
  opens in one transaction with one timestamp. Request IDs and revisions protect
  against replay and stale commands. Active session lookup uses employee ID
  without a work-date limit. Local storage helps remember the employee and retry
  a request, while the database establishes active state.
- The existing Task Timer keeps its separate recovery state, APIs, quantity
  rules and reports. Switching modes or production items does not stop, move or
  link a detailed task timer. Production reports exclude `time_logs` entirely.
  Finished unlinked production sessions contribute to employee/product totals
  and have no batch allocation.
- Future detail attribution can reference `time_logs.id` and the production
  session UUID, with explicit interval/output allocation. Do not copy production
  durations into task records or sum the two data sources as a combined total.
- `GET /admin/employees/legacy-review` is a read-only diagnostic showing
  historical names with candidate roster IDs, unresolved names, and multiple
  matches where present. Even a single candidate is unverified. Old retired
  choices may represent prior renames or different people and must be reviewed.

## Deployment and rollback considerations

1. On an isolated copy, review Phase 3's migration preview and this phase's
   employee-name diagnostic. Batch options only use unique permanent batch IDs
   and unambiguous product mappings. Unresolved records remain available
   through product-only tracking, explicitly unlinked.
2. Before any authorized production deployment, privately back up the primary
   database and authoritative calendar. The application startup creates three
   new tables and their indexes. Phase 4 does not backfill legacy employee
   aliases or run the Phase 3 identity migration.
3. Keep both app versions away from simultaneous roster edits during rollout
   or rollback. The older rename implementation changes identity and its
   seeding does not know about reserved aliases. If rolling back after sessions
   are recorded, preserve the new tables and calendar UUIDs. Disable employee
   edits in old deployments operationally and reconcile any open sessions before
   reverting or before employees resume time capture. No down migration is
   provided.
4. After approval, work through the acceptance checklist below before relying
   on the new timer. Do not deploy or perform a production migration as part of
   local development.

## Browser acceptance on an isolated instance

- Follow the Phase 3 runbook and create two same-product batches with different
  planned quantities. Reorder them and move one to a new day. Check that its
  batch/task IDs, hours, staffing, checklist and completed dates survive.
- In Employee Names, rename an employee. Verify the ID is unchanged, the old
  name is reserved, and previously saved detailed entries still show the
  historical name. Retire and reactivate by selecting the same roster record.
- On a phone viewport, open Timer, select an employee and choose a batch.
  Start, pause, resume and switch to the other same-product batch. Check that
  pause time is excluded and old finish and new start timestamps match.
- Refresh or use a fresh browser context and select the same employee.
  Confirm that the server restores the running or paused session. Try starting
  from both devices. Only one start should succeed. Finish without quantity.
- Run a Task Timer inside the production session. Switch back to Production
  Tracking and move to another batch. Verify the detailed timer keeps running,
  can still save quantity and notes, and appears only in its original reports.
- Under Admin → Production Labor, try each filter, inspect a session's history
  and save a correction. Submit a deliberately overlapping correction. The
  proposed overlap should be retained for review without changing the original
  interval, and the flagged session should be excluded from finalized totals
  until a non-overlapping correction or documented original interval is saved.
- Verify an overnight session appears across the appropriate Central dates.
  For DST, use fixtures so a spring workday has 23 hours and a fall workday has
  25 hours. Finished sessions alone contribute to finalized totals.

## Limitations and decisions

Phase classification is optional in the API. The employee interface does not
ask for it. A future phase change should use an interval boundary rather than
rewrite a whole session. The admin correction UI accepts explicit UTC ISO
timestamps and only edits finished sessions. It preserves exact recorded pause
intervals. Open sessions require the employee to finish them; there is no
assumed shift length or automatic closure. Finished records awaiting review
remain out of finalized totals.

Decide who may make or approve corrections, whether personal authentication is
required on shared devices, how duplicate or historical employee names should
be resolved, who can close abandoned sessions, and what happens to a detailed
timer when its production session switches. The next phase can add reviewed
detail attribution and batch output/progress, before using the combined data
for estimated-versus-actual work and labor capacity.
