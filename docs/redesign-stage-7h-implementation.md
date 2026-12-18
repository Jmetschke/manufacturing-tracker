# Manufacturing Tracker Stage 7H implementation and verification

December 17–18, 2026, Central Time. Work began on `bulk-inventory-locations` at `9c6d4a8e2af7755191e2f7fa28e56e1b9a2f7efc`. The final tested application checkpoint is `74564c52e0d58de81b561f976ff270ae99e58ba2` on the same branch. Stage 7H.5 records integrated verification and the owner handoff in a documentation-only checkpoint. The pre-existing tracked `.DS_Store` modification was excluded from every checkpoint.

| Local checkpoint | Scope |
| --- | --- |
| `81d039b` | Stage 7H.1 architecture and shared data review |
| `2d9e6df` | Stage 7H.2 calendar redesign |
| `2d16896` | Stage 7H.3 employee Today's Production worklist |
| `4ca5c07` | Stage 7H.4 exception dashboard and integrated workflow improvements |
| `74564c5` | Active legacy calendar work and applicability follow-up |
| Commit containing this report | Stage 7H.5 verification and owner preview preparation |

The baseline passed 173 of 173 automated tests. The original Stage 7 preview on port 38777 and the inactive Stage 7G candidate on port 38778 were identified before work began. The architecture review in `redesign-stage-7h-architecture.md` documents the Stage 7G completion receipt, legacy links, allocation relationships and shared calculation services.

## AT-015 — Employee Today's Production

`public/app.js`, `public/index.html`, `public/production-progress.js`, and shared responsive styles now present compact operational category controls and a prioritized list of manufacturing work. Today's cooks, earlier assigned work, and earlier active carryover are identified separately. Unstarted future cooks are excluded from the ordinary daily list. A logged-in employee can select their identity once for in-place requirement confirmations. Cards show descriptive priority, product, brand, batch reference, quantity, assigned work, completed required-task count and the next incomplete required task. Calendar milestone counts are identified separately when a saved requirement checklist is unavailable. Progress counts do not represent labor-weighted percentages.

View Checklist uses the existing versioned requirement sequence and the same confirmation operation as the employee Production Tracking and administrator checklist components. Selecting a later requirement lists earlier incomplete required tasks. Cancellation leaves the calendar and receipt unchanged. Approved completion is reflected in the card's next-task summary. A completed modern checklist is shown in the completed list, with distinct calendar and regulatory milestones still accessible.

Batch Details contains the existing Metrc field, priority editor, notes, output evidence and unlinked calendar milestones. Explicit reviewed checklist links are excluded from the duplicate generic editing controls. The compatibility completion operation remains available for batches without a usable modern checklist. The daily checklist projection from `GET /production-daily-work` exposes operational data only. The existing access boundary and location-specific databases remain in use. Legacy task duplicates with explicit allocation links are suppressed, and the other kitchen, processing, event and test pickup sections remain available.

Priority order uses the existing effective review priority or calendar priority, then the oldest applicable outstanding date and deterministic identifiers. Priority editing retains the original calendar operation. If an administrator has set a separate reviewed priority, Batch Details explains why that review controls the effective order. After a successful requirement confirmation, the card updates its calendar revision and milestones before the next authorized Metrc or priority operation. A failed work projection requests a refresh instead of opening potentially conflicting generic controls.

The three-mode employee browser run verified task counts, next task, canceled and confirmed preceding work, shared admin receipt, unchanged labor-session count, separate Metrc editing, and priority saving. It also exercised cryptographically random request IDs with the secure-context-only UUID convenience method unavailable, which supports these actions in the local HTTP preview. Physical Safari remains an owner check.

## AT-016 — Production Calendar

`public/admin-calendar-view.js`, `public/admin.html`, `public/admin.js`, and `public/application-shell.css` retain the original six-week calendar and two-week navigation. Today and Add Batch shortcuts, selected-day editing, equal seven-column desktop layout, compact batch cards, and a vertical day list on narrower screens now use the available workspace. Clicking a batch opens its details and the existing editor. The Production Needs PDF report uses its existing upload and state inside an on-demand dialog. The existing print action remains available.

The calendar no longer injects large forecast or workload overlays into each week and day. The optional daily capacity display calls the existing capacity endpoint, including absence, driving, commitments, and incomplete-data flags. A capacity comparison can show a provisional value or minimum known shortage when authoritative inputs are incomplete. Unknown availability is preserved.

`GET /admin/outstanding-production/calendar-work` supplies active, outstanding saved allocations. Activity is established by recorded finalized or open labor, an explicit reviewed in-progress state, confirmed or reported requirement progress, recorded output or existing operational calendar milestones. Calendar age, a forecast and a planned allocation alone do not establish activity. Regulatory Metrc confirmation alone does not establish manufacturing activity. Closed or unresolved duplicate batches are excluded from this active allocation display. A future unstarted batch retains its complete forecast and allocations while displaying a compact cook card. A genuinely active batch can have work displayed regardless of its cook date.

Modern task cards use the existing allocation ID, requirement ID, revision and forecast snapshot. Drag-and-drop or Move Task opens the existing allocation preview with the destination date. Reviewed warnings, duplicate allocation validation, existing capacity safeguards, and revision checking remain in force. Completed or closed work retains its original date. A date movement involving previously reported progress or historical scheduled work requires review of the outstanding hours and an override reason. Existing allocation records lack a separate measured completion status for each allocation fragment, so an administrator must review the work split rather than assume a completed portion can be moved. Independent moves retain the cook date and original allocation history.

Explicitly dated and outstanding legacy manufacturing tasks also appear for a batch with reliable evidence of activity. This uses the existing legacy allocation projection and permanent task IDs. Explicitly replaced legacy tasks are suppressed to avoid duplicate calendar cards. Unmapped legacy tasks use the original day editor when detailed rescheduling is needed. No new task identity or task schedule is generated by the calendar presentation.

The existing coordinated Move Cook implementation retains its permanent IDs, reschedule preview, downstream options, history, revision checks and split-calendar recovery. The targeted browser cook-move regression exercised desktop drag-and-drop and mobile Move Cook with retained allocation history. The active-task browser scenario verified a due legacy task hidden before activity and visible after confirmation, independent modern work rescheduling, and a preserved original cook date. The six-width calendar browser check exercised 375, 390, 768, 1024, 1280 and 1440 pixels, opening Production Needs, capacity toggling and the selected day editor. The earlier broad rescheduling browser script has a cook-move-only mode for the two relevant moves. Its older dashboard and checklist locator sequence was outside this run; those workflows were separately tested with the current Stage 7G and 7H browser tests.

## AT-017 — Outstanding Production

`server/production-work-state.js` and `server/outstanding-production.js` project manufacturing exceptions from the authoritative lifecycle, current allocations and existing `calculateManufacturingProgress` model. The existing board API retains its previous behavior for existing callers. The redesigned dashboard requests the additional exception worklist projection. The default scope prioritizes active and genuinely overdue batches. Advanced scope controls retain access to unstarted future work, historical work, closed work and all records. Historical unresolved records remain available for investigation rather than being routinely classified as current exceptions.

| Exception | Rule |
| --- | --- |
| Overdue scheduled work | An applicable outstanding allocation has an assigned operating date earlier than today, or an existing reviewed batch deadline has passed while required work is open. An unstarted cook with an existing modeled overdue cooking requirement is also an exception. |
| Behind expected progress | Reliable compatible finalized labor and forecast information support an existing expected manufacturing milestone that has been exceeded without confirmation. The current calculation's comparison rules are reused. Labor-based delay remains distinct from calendar delay. |
| Needs scheduling | There is evidence of activity and an applicable outstanding requirement has no assigned date. A currently valid upcoming allocation remains scheduled work. |
| On track | Active work has no identified exception and sufficient reliable information for a meaningful comparison. |
| Unable to assess | An incomplete or stale forecast, unresolved calendar state, missing comparison evidence, labor awaiting review, or uncertain remaining work prevents a confident assessment. |

Each batch appears in one group, using the most significant applicable exception. Additional issue labels remain visible. Summary counts may overlap and the interface explains this. Unstarted future work and historical closure records can appear in the secondary Future and historical production group. Incomplete historical records without a modeled cooking requirement or assigned date do not acquire an invented overdue deadline.

`public/outstanding-production.js` presents a compact summary, primary search, exception and priority filters, and collapsed Advanced Filters. Existing brand, cook range, assigned date, task, phase, lifecycle, forecast, allocation and progress filters and pagination remain accessible. Work cards show separate confirmed and expected progress indicators where dependable, estimated remaining labor and known subtotal warnings, specific assigned dates, oldest overdue date and days overdue. Known overdue labor sums the overdue assigned person-hours capped by each requirement's supported remaining estimate once per requirement. Missing or uncertain estimates make the subtotal incomplete. This avoids double counting a requirement split across multiple dates.

Manage Checklist opens the same Stage 7G administrator component. Reschedule Outstanding Work opens the existing requirement scheduling controls. The relevant detailed batch, proof, original forecast, production requirements, and corrective workspaces remain accessible. Rescheduling triggers current exception recalculation while the former assignment remains in allocation history. Completing a checklist refreshes the worklist. Neither operation creates labor sessions.

Three new automated cases cover older cooks with valid future work, activity detection, allocated-date urgency, capped overdue labor, overlapping exception categories, rescheduling, unknown forecasts and closure. The browser exception scenario created an active batch with dated overdue allocation, checked the precise overdue count and age, moved the task independently via the calendar, verified the absence of the current overdue indicator and checked both original and revised allocation records.

## Cross-workspace consistency and database authority

The three workspaces use permanent batch and task IDs. The read projections use the applicable saved profile and forecast, current allocation revision, calendar data, confirmed requirement evidence, approved rates and recorded labor. The existing operations write through the authoritative calendar and labor services. No schema, dependency, historical rate, calculator formula, identity, forecast snapshot or authority migration was introduced. Old calendar editors and historical reporting routes remain available.

Illinois primary commits the checklist and audit receipt together and uses the existing shared-calendar publication mechanism. New York legacy split commits the calendar receipt atomically in the authoritative calendar database and retries delivery to the separate labor store. New York single-store uses the common database. The same workflow is shared by both locations. The existing three-mode employee checklist, administrator checklist and split audit recovery regressions passed. The legacy split configuration still requires readable labor-side evidence during validation. Stage 8 architecture alignment remains deferred.

Some legacy operational tasks lack a reviewed relationship to a modern requirement or explicit allocation. They remain visible through the legacy workflow and are not treated as detailed requirement completion. Uncertain quantities, historical attribution and fragment-level progress remain visible limitations. The dashboard does not turn unknown information into zero labor or a completion confirmation.

## Integrated verification

| Check | Result |
| --- | --- |
| Starting macOS suite | 173 passed |
| Final macOS suite | 176 passed, 0 failed, 0 skipped |
| Final Debian 12 linux/amd64 suite, Node 24.14.1 | 176 passed, 0 failed, 0 skipped |
| Independent labor calculation fixtures | 16/16 passed |
| Shooters pH and quantity calculator equivalence | 2/2 passed |
| Clean Linux npm ci and Render-style npm install | Passed with lifecycle scripts and matching lockfile checksum |
| Linux native SQLite | 3.44.2 loaded and queried |
| Linux npm start | Exact application SHA served, synthetic admin authentication and calendar read passed |
| Chromium shell, employee, and admin checklist workflows | Passed Illinois primary, New York split and New York single-store |
| Durable checklist receipt and audit recovery | Passed three-mode browser regression, including split failure and recovery |
| Production Calendar | Six required viewports; compact layout, date editor, modal, capacity and desktop/mobile cook movement passed |
| Outstanding work and independent moves | Mobile browser exception and reschedule scenario passed; active legacy task visibility passed |
| Stage 7G responsive regression | Eleven widths passed in populated Orders and Catalog |
| Stage 7G storage and analytics | Targeted browser regression passed |
| Security audits | Both reported 10 existing findings |

The full automated suites include the existing authority, identity, forecast, capacity, availability, receipt, permission, calculation, inventory, and history tests. Browser checks covered the redesigned workflows and their principal breakpoints. Separate physical-device testing, installed-app upgrade verification, actual printer output, hosted database behavior, all combinations of advanced exception filters, and exhaustive manual PDF and scheduling permutations remain outside this verification. The three-mode browser matrix did not repeat every possible allocation move in each configuration. The targeted cross-workspace move test used Illinois primary and the coordinated cook-move browser fixture used New York single-store; shared authority and recovery remain covered by the existing automated and checklist regressions.

## Security and release readiness

The dependency manifest and committed lockfile match Stage 7G. Both npm audit modes report 2 low, 4 moderate, 3 high and 1 critical finding in the previously identified SQLite native installation chain. Functional verification does not approve these findings. No security remediation, package upgrades, production database actions, remote Git changes, deployment or infrastructure changes were performed. Owner acceptance, physical checks and review of outstanding security findings remain release gates.

## Isolated owner acceptance previews

- Original preview, port 38777, still serves `6e99748e4099066f84d229696f28749c3bdffdcc`. Its original calendar and labor data and source remain intact.
- Stage 7G candidate, port 38778, remains inactive at `f65474fe4c19128ab48f2ad5315fc6951869c041`.
- Stage 7H preserved-record candidate is prepared but inactive at `/private/tmp/manufacturing-tracker-stage7h.PVgW4s`, port 38780. The read-only copies of the original synthetic preview contain 63 primary tables and 2 shared tables, with 5 calendar dates in each database. SQLite integrity and foreign-key checks passed, per-table counts matched the source, and shared calendar projections matched. Only the candidate's local authority target marker was retargeted. An independent reset snapshot was made.
- Stage 7H reference walkthrough is separately prepared at `/private/tmp/manufacturing-tracker-stage7h-reference.YhjV6R`, port 38781. The seed was verified in a separate loopback-only test instance. Its publication queue was allowed to drain before the backup. The resulting inactive walkthrough contains 63 primary tables, 2 shared tables and 8 calendar dates. Counts, foreign keys, integrity and calendar projection were verified, and a reset snapshot was made. Reference scenarios include the overdue 350-piece batch, 750-piece labor-based exception, 275-piece unscheduled batch, 420-piece on-track batch, and 500-piece insufficient-information batch, plus future production and a staffing shortage.

Both Stage 7H preparations contain the exact tested application SHA. Neither was started. The [owner acceptance guide](redesign-stage-7h-owner-acceptance-guide.md) explains how to activate them following approval and conduct the three-workspace walkthrough.
