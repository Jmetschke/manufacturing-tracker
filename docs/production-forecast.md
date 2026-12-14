# Production labor forecast preview

From **Admin → Production Requirements**, select a published profile version and open **Preview Batch Labor Forecast**. The hypothetical preview accepts an example quantity and does not save a forecast. Enter counts for fixed-per-occurrence work. Required requirements apply automatically, optional requirements can be included explicitly, and undecided conditional or alternative paths keep the forecast incomplete. Selecting one alternative resolves the other members of that group for that calculation. Condition descriptions are displayed for an administrator to interpret.

Open **Saved Production Batch Forecasts** to choose an existing permanent batch or enter its ID. Inspect the current calendar quantity and prior snapshots, enter the estimate purpose, and explicitly confirm the selected published profile version and the scheduled quantity basis. Saving uses the current authoritative calendar quantity for that batch, independent of the hypothetical input. Choose **Save Original Forecast** for the baseline or **Save Revised Forecast** to append a revision. A later profile publication does not change the selected or recorded version. A profile published with an effective date after the batch date can be selected explicitly and carries a warning.

## Storage and calendar integration

The additive `production_forecast_snapshots` table stores one immutable baseline per permanent batch ID and a linear revision history. Revisions refer to the immediately previous snapshot and preserve the original. The snapshot includes the product and published profile version, scheduled quantity and confirmed basis, a single-batch scope, explicit inclusion/exclusion decisions, occurrence counts, line calculations and approved rate evidence, known and complete labor totals, phase totals, warnings, purpose, recording timestamp, administrator role, and engine version. A request ID makes a retry idempotent. A stale previous snapshot ID or changed calculation inputs prevent concurrent saves from overwriting another user's work. Updates and deletes are prohibited by database triggers.

Batch matching reuses the permanent ID and mapped product from the authoritative calendar, with duplicate IDs and ambiguous product mappings left unresolved. Calendar moves, date changes, reorderings, and assignment changes do not change the relationship. The snapshot stores the calendar date when saved for context. A quantity or product change flags prior snapshots for review. A missing quantity can be recorded as an incomplete estimate. A removed or unmapped batch remains inspectable by ID, with its history intact. When primary and calendar databases differ, the saved forecast records the inputs read from the authoritative calendar at save time. Changes after that read are visible on the next inspection.

The same calculation service is used by previews and saved snapshots. Phase subtotals and known batch labor remain visible when a complete total is unavailable. Waiting time is displayed separately and actual production labor is never added to the estimate. Saved snapshots are read as stored. They are not recalculated against later timing observations, edited tasks, or later profile versions.

App startup creates the snapshot table, indexes, and triggers. There is no forecast backfill or automatic historical profile assignment. Back up the primary and authoritative calendar stores and verify against disposable local fixtures before an authorized deployment. Keep the additive table and existing snapshots if the application is rolled back. Production cards, capacity planning, downstream scheduling, and progress reporting consume these snapshots.

## Work, labor, and output quantities

For the confirmed manufacturing Counting and Bagging operations, historical seconds per unit describe each individual piece handled. A batch scheduled in pieces uses that full piece count for labor. When the scheduled unit differs, confirm a structured conversion from scheduled units to individual pieces handled. The forecast displays pieces handled, approved rate and basis, labor calculation quantity, estimated person-hours, finished output and grouping, and packaging materials where configured.

| Requirement | Scheduled pieces | Finished output | Rate | Calculation | Labor |
| --- | ---: | ---: | --- | --- | ---: |
| Counting (5's) | 5,000 | 1,000 groups | 4 seconds per piece | 5,000 × 4 | 20,000 seconds, about 5.555556 person-hours |
| Bagging (20's) | 5,000 | 250 bags | 8 seconds per piece | 5,000 × 8 | 40,000 seconds, about 11.111111 person-hours |

A grouping size or rounding change affects expected output and any materials calculated from that output. For example, rounding 5,003 pieces down to 1,000 groups leaves 5,003 labor units. Remaining-labor work must translate any output-based progress to the approved labor basis using a reviewed relationship. Future production cards, capacity planning, and packaging requirements should retain the same distinctions.

Tasks with an explicitly approved rate per finished package, case, weight, batch, or occurrence can still use that rate's own basis. A missing or incompatible rate basis leaves labor unresolved. The preview reports a known subtotal where it can, and withholds the total when a selected requirement is unresolved. Waiting time stays separate.

## Configure or revise a profile

- Known catalog options include Counting (5's), Counting (SB 5's), Bagging (5's), Bagging (10's), Bagging (20's), and Bagging (SB 25's). Suggestions recognize case, spacing, and straight or curly apostrophes for these exact options. Duplicate or conflicting matches are not auto-mapped. Swag Counting and Counting/Verifying Order are outside these suggestions.
- In a draft requirement, open **Individual Units, Finished Output, and Packaging**. Review any suggested values. Confirm the individual-piece labor choice and piece bases, then confirm how finished output is calculated and rounded. Add material quantities derived from finished output, or a fixed material quantity per batch, where needed.
- Phase 7 already separated the scheduled basis, task work quantity, and historical timing basis. The output basis was descriptive. Phase 8 adds independently configured handled-piece and finished-output conversions plus optional material requirements to the version JSON. It reuses the existing conversion and rounding validator. Those quantity fields require no schema migration. Saved forecast snapshots use the additive table described above.
- Existing published snapshots are preserved. A new forecast of a recognized Counting or Bagging requirement whose piece basis is unconfirmed is unresolved. Use **Create New Draft from This Version**, confirm the labor and output configuration, review the historical timing mapping and rate, then publish the new version. No historical quantities, averages, production output, or existing forecast snapshots are rewritten.
