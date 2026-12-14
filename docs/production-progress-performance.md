# Production progress and performance

## Employee workflow

In **Timer → Production Tracking**, select an employee and a production batch, then open **Manufacturing Requirements**. Open the requirement to report approximate progress or confirm completion. Manufacturing status is independent of the production and detailed timers. The Daily Report checklist remains available. When an administrator has reviewed an exact checklist relationship, confirmation in Production Tracking updates that same step. It does not require a second confirmation. An employee can correct a linked checklist confirmation. Non-checklist terminal records and conflicting scope require administrative review before reopening.

Employees can report Not started, About 25%, About 50%, or About 75%. An unreported requirement has unknown progress. No completed-piece count or detailed task timer is required. Progress written through the employee controls records the selected active roster identity and timestamp. The app still uses shared access codes. A roster selection is self-reported, and a checklist update from the general Daily Report can have an unknown actor. Review corrections preserve prior revisions.

## Labor and progress

| Measurement | Calculation and use |
| --- | --- |
| Finalized batch labor | Sum eligible finished-session active time across employees for the permanent batch ID. Pauses and pending corrections are excluded. Unlinked product time remains separate. |
| Open-session provisional labor | Paused sessions contribute stored active time. Running sessions contribute elapsed time less pauses. Pending sessions are excluded. Provisional labor is displayed separately and is excluded from finalized performance and projections. |
| Expected labor progress | Finalized person-hours divided by complete applicable approved hours. The bar stops at 100% and the numeric ratio retains the overrun. Incomplete or unreconciled scope does not supply a complete ratio. |
| Confirmed labor-weighted progress | Sum approved labor for operationally confirmed requirements and divide by the complete applicable forecast. Completion counts include confirmed zero-labor requirements. Administrative closure, cancellation and not-applicable status do not establish completion. A forecast still carrying excluded work requires scope reconciliation. |
| Expected milestones | Use cumulative approved person-hours only when reviewed prerequisites establish a single order. With parallel or uncertain order, a uniquely mapped Detailed Task Timer can support an individual labor comparison. A phase with exactly one requirement can provide a separately labeled phase-level comparison. Neither can confirm completion. |
| Forecast exceeded | Positive finalized labor above the complete applicable forecast. The milestone review warning uses a strict exceedance of the expected labor threshold without confirmation. There is no assumed efficiency tolerance. |

Three people working two hours each contribute six person-hours. Detailed attribution is a subset or classification of existing production time. It is never added to finalized batch labor. Prerequisite waits use elapsed calendar time from confirmed completion. Reaching a labor milestone does not satisfy a waiting period. Labor beyond confirmed milestones can represent work underway and does not establish waste or individual performance.

The engine selects the newest applicable saved revision, retains the original estimate, and warns when a newer saved snapshot is stale. An incompatible scope suppresses original-to-actual comparisons. Evidence that predates a changed labor quantity, basis, task mapping, or conversion requires review against the new scope. Historical confirmation remains inspectable even when it cannot safely drive the current calculation.

## Evidence and remaining labor

Operational confirmation takes precedence, including a reviewed checklist observation. Confirmed completion leaves zero forecast labor for the approved scope unless reviewed rework was added. Explicit Not started retains the full estimate. Reported approximation takes precedence over compatible quantities if the sources agree. When they differ by more than 12.5 percentage points, half of one reporting increment, flag the discrepancy and withhold the requirement estimate. A positive quantity or completed setup also conflicts with an explicit Not started state.

A reviewed compatible quantity can reduce variable labor. In **Review Requirement Status and Dependencies**, record a reviewed completed quantity in the labor basis or link accepted output from a specific permanent generated task. Include the review reference. For a linked output, confirm its basis and the number of approved labor units it represents per output unit. Use a factor of one only when the quantity measures the same work in the same basis. A single output group cannot be linked to multiple requirements in the same batch. Ambiguous and suspected duplicate output groups are withheld. Batch-wide output is never applied to all tasks. Rejected output is preserved and may prompt rework review. Counting and Bagging continue to use approved individual pieces handled even if finished groups or bags use a different count.

Variable remaining hours equal approved variable hours times the unfinished fraction. A confirmed setup can remove the fixed setup hours. Otherwise the planning estimate retains setup, with uncertainty if its status is unknown. Fixed occurrences decrement only with compatible reviewed whole occurrences. Fixed and manual estimates without suitable evidence remain uncertain. An administrator can record supported remaining person-hours for an unfinished requirement and cite the reviewed evidence. Reviewed extra labor is added separately as rework. Unattended waits never enter remaining labor.

The planning subtotal retains the full forecast for unfinished work with unknown progress. The workboard distinguishes that scenario from supported remaining labor and exposes unresolved requirements. Projection is finalized labor plus a supported remaining estimate. It is withheld when completion, evidence, or scope is unresolved or known pending, open or unlinked labor prevents a reliable full comparison. Actual labor is never subtracted from forecast to infer remaining work.

## Cards, workboard, schedule and reporting

- **Production cards** show the shared calculation under **Manufacturing Progress**, with phase, requirement, completion and scheduling details. The existing Labor Forecast disclosure and checklist remain available.
- **Outstanding Production** shows batch progress, unfinished forecast, future allocations and unallocated forecast. Filters isolate forecast overruns, confirmation reviews, incomplete remaining estimates, overdue work, confirmed completion and administrative closure.
- **Production Capacity → Remaining Work and Future Allocations** compares supported estimates with compatible allocations for the same requirement and saved forecast. The planning cohort includes older unresolved work up through the selected window and work scheduled within the window. Future coverage uses allocations wherever they are dated on or after the current Central workday. Potential gap and excess describe review opportunities and do not change scheduled demand or allocation history.
- **Daily Report** shows progress for independently allocated work on the selected date. It continues to show legacy planned labor and assignments through the existing views. A pending reschedule suppresses confirmed-date and overdue claims in the progress calculation. Historical postponements remain visible in Cook Rescheduling History. Confirmed current delays use the revised cook and allocation dates.
- **Production Performance** filters the current cook-date cohort by product, brand, phase, requirement, batch, forecast version and completion classification. It separates active projections, confirmed completed results and administrative or unresolved closures. Completion dates reflect the latest confirmed requirement timestamp when each required timestamp is known. Product grouping uses the same product, published profile and compatible saved scope. Variance percentage is aggregate variance divided by aggregate approved labor. Completed cohorts with fewer than three eligible batches are labeled limited. Filters select matching batches; phase and requirement filters also narrow the separate requirement comparison.
- **Requirement Performance and Attribution Coverage** loads comparable completed batches from the current result page on demand. It reports recorded attributed hours and coverage rather than distributing batch labor by forecast weights. An attributed task can represent only part of the work. Review timing coverage, rates and published profiles through **Production Data Readiness** and **Production Requirements**. The dashboard makes no automatic rate or profile changes.

## Data and release

Phase 12 reuses the existing immutable work reviews, calendar checklist, forecast snapshots, labor sessions, output and allocation history, and rescheduling journal. New review metadata lives in work review JSON. Startup adds the nullable `production_checklist_observations.employee_id` column to the primary database. The calendar JSON can retain the last employee progress request identity per linked step. There is no historical backfill, required external service, or manual data migration in Phase 12. Keep the new column and JSON fields during rollback. Back up primary and authoritative calendar data before any authorized release.

Phase 11 already used separate authoritative calendar and primary checklist-observation writes. The application reports an observation write failure while keeping the authoritative checklist. Review employee identity and observation history against saved calendar state after a partial failure. Phase 12 does not introduce an external staging deployment.

Before coordinated release, verify representative profile and requirement scopes, employee access and shared-sign-in expectations, checklist mappings, setup and rework evidence, current grouped-output conversions, historical coverage, and date/variance filters. Rehearse startup and backup restoration with separate disposable SQLite databases. Finish physical-device touch, native desktop drag, and representative-volume checks before enabling the workflow on live data. Document the known unrelated equipment import fixture failure separately.

## Implementation and verification record

**Phase 11 checkpoint**
`98efa37a10650e3d1f08d89c5608531acea0be02`

**Independent calculation fixtures**

| Fixture | Verified result |
| --- | --- |
| A · Simultaneous employees | Three finalized two-hour sessions produce six person-hours. Open and pending time is separated. |
| B · Expected progress | 24 hours against 40 displays 60% without confirming work. |
| C · Confirmed progress | 20 approved confirmed hours against 40 displays 50%. |
| D · Sequential milestone | Counting crosses its 25-hour milestone at 26 hours and asks for verification. |
| E · Parallel work | Batch labor supplies an aggregate comparison and leaves individual milestones uncertain. |
| F · Approximate remaining | 25% reported against a 12-hour variable estimate leaves nine hours. |
| G · Unknown progress | A ten-hour unfinished requirement remains a ten-hour planning estimate, with its actual remaining estimate unresolved. |
| H · Fixed setup | Confirmed setup and 50% of eight variable hours leaves four hours. Unknown setup retains uncertainty. |
| I · Projected variance | 26 finalized hours plus 15 remaining projects 41 hours and a one-hour variance. |
| J · Forecast exceeded | 45 versus 40 displays 112.5% with open work still open. |
| K · Rescheduling | Current overdue checks use the revised date. The original forecast and recorded labor remain linked. Pending persistence suppresses confirmed schedule claims. |
| L · Original and revised variance | 48 actual against original 40 and revised 45 preserves +8 and +3 hours. |
| M · Future coverage | 15 supported remaining hours and 10 compatible allocated hours leaves a five-hour scheduling gap. |
| N · Grouped output | The two 5,000-piece labor bases remain independent of group and bag output. |
| O · Weighted performance | 45 aggregate actual hours against 40 approved is +5 hours and 12.5%. |
| P · Incomplete forecast | Known subtotals remain visible while expected pace and complete projection remain unresolved. |

**Verification.** 147 of 148 automated tests passed. The only failure was the known equipment inventory import test, which expected HTTP 201 and received 400. The local Chromium fixture passed desktop and emulated iPhone workflows for the production card, performance filters and attribution section, Daily Report, capacity planning, and the existing rescheduling workflow. Employee direct touch passed partial progress, completion through a reviewed checklist link, and correction. Desktop rescheduling was exercised with dispatched drag events. Physical-device touch and native desktop dragging were not exercised.

**Files.** New files are `server/manufacturing-progress.js`, `server/production-performance.js`, `public/production-progress.js`, `tests/manufacturing-progress.test.cjs`, and this document. Integration edits cover `server.js`, calendar storage, outstanding production, production labor, evidence, snapshot and rescheduling services, the admin and employee pages, card forecasts, tracking, capacity and work views, and their local regression fixtures. The roadmap, release plan and employee quick start were updated.

**Administrator review before release.** Approve which checklist and output links genuinely establish requirement progress, which prerequisites establish sequence, and what selected-employee attribution should mean with shared access. Review setup/rework practices, comparable rate cohorts, and whether the documented warning thresholds fit operational expectations. Where profile scopes differ, reconcile or compare separate cohorts. The detailed requirement dashboard uses the current result page and is not a full historical timing scan.

**Coordinated release preparation.** Review and checkpoint Phase 12 only after acceptance. Rehearse backups, restore, startup on both database roles, and split-store recovery locally. Finish device and volume acceptance, then review the existing Render and Turso release plan under separate authorization. Phase 12 was subsequently checkpointed locally as described in the [final integration review](production-final-integration-review.md). No push, deployment, staging service, or live database access occurred.

In reviewed primary-authority mode, checkbox state and audit observations commit together in primary. The shared database receives only an asynchronous compatibility projection. Both checked-in planning readers display checklist-based completion, so those fields remain in the projection. Employee attribution, timer data, approximate progress, labor estimates and observations remain in primary. See [shared schedule authority and rollout](production-labor-release-plan.md#shared-schedule-architecture-review).
