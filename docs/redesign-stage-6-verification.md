# Manufacturing Tracker Stage 6 verification

December 16, 2026, Central Time. The complete brief and closing marker were received. The clean starting checkpoint was `ecd0a78b821c74a48f5439e3267b8ede9656490d` on `bulk-inventory-locations`. The local comparison baseline was `5e8c8d80fcabee8f905c8f538f6a96d58f1cdd3c`. All records were synthetic. The New York deployed revision, both production deployments, and their credentials and databases were outside the test environment.

## Preservation matrix

The baseline and candidate navigation, changed source, route registrations, and regression fixtures were compared. “Preserved” below applies to the behavior listed in the evidence column. Coverage gaps are listed separately.

| Previous interface or workflow | Current destination | Classification and evidence |
| --- | --- | --- |
| Admin Entries | Labor → Detailed Timing History | Approved redesign. Recorded quantities and durations, filtering, CSV, and correction entry points remain available. |
| Entries for Review and timing attribution | Labor → Review | Approved redesign. Browser exercises separate correction, detailed review, and attribution queues with synthetic evidence, and the suite covers overlap and attribution isolation. |
| Production Labor | Labor → Batch Sessions | Approved redesign. Session summaries, corrections, active and finalized labor, status filters, and review links exercised. |
| Batch Tracker | Batch Checklist History | Presentation change. Cross-date history remains independent of Labor. |
| Employee Timer and Detailed Task Timer | Production Tracking and Tools → Optional Detailed Task Timer | Approved redesign. Batch-first sessions with optional detail; standalone and session-linked details exercised. |
| Daily Report | Today’s Production on both portals | Presentation change. Checklist, batch details, and links exercised; historical checklist views still exist. |
| Admin Calendar and employee Schedule | Production Calendar on both portals | Presentation change. Calendar edits, date movement, checklist preservation, print-mode invocation, and legacy reads exercised. |
| Outstanding Production, Production Performance, availability and production capacity | Outstanding Production, Production Performance, Employee Availability, and Capacity & Forecasts | Presentation and navigation changes. Existing service endpoints remain; forecast, allocation, reschedule and progress scenarios ran. |
| Item & Task Management, production requirements and data readiness | Catalog & Task Rates, Production Requirements, Data Readiness, and Employee Directory | Presentation change. Existing task/rate and readiness service tests pass; complete browser CRUD for every configuration remains open. |
| Ordered Items, invoice uploads, and intake | Inventory → Ordered Items, with Overview shortcuts | Presentation change. Single and multi-PDF browser uploads, parser variants, invalid input, and HTTP record comparison exercised. |
| Received Items and mapped storage | Inventory → Received Items & Storage | Presentation change. Receive, edit, reject, retry, undo and delete transactions exercised, plus mapped storage quantities and rollback tests. Room inventory print entry point remains. |
| Bulk Inventory Locations | Inventory → Bulk Inventory Locations | Presentation change. Separate catalog/storage, quantity/date validation, search, notes, movement, audit, history, and conflict safeguards covered. |
| Current Packages | Inventory → Current Packages | Presentation change. Preview/confirm, safe rejection, master creation, lineage, history, classification, FEFO, restore and permission tests passed. Employee cards exclude non-active masters. |
| Delivery Assignments | Inventory → Delivery Assignments | Presentation change. Workbook date/driver grouping, future replacement, historical preservation, and card persistence contracts remain. |
| Quantity Calculator and Shooters pH Calculator | Tools on employee portal and Overview shortcuts from admin | Presentation change. Baseline JavaScript, validation and results compared numerically. |
| Alert Recipients, alerts, and Connected Apps | Configuration → Alert Recipients, alerts panel and Connected Apps | Presentation change. Existing alert digest and delivery fixtures, shell links and switching warning exercised. Live messages and external sites were outside scope. |
| Equipment, production-needs and workbook routes | Existing endpoints | Preserved in source. Existing equipment import/receiving suite and representative workbook previews passed. Full visual navigation, editing and print coverage remains open. |
| Access, refresh, install and browser titles | Access page, application shell and install control | Approved redesign. Location branding, manifests, protected network requests, cache scope, and deployment validation exercised locally. |

The server diff retains the existing registered routes and adds shell HTML handlers and the administrator-only Operations Overview GET sections. Production overview helpers add read models to the existing production services. Existing inventory endpoints live in `server.js`, `server/bulk-inventory.js`, `server/delivery-assignments.js`, and `server/current-packages.js`. Existing admin and employee access plus mismatched deployment rejection were exercised. A complete method-by-method permission and control matrix remains open.

## Inventory and logistics

- **Ordered Items and invoices.** Browser submissions exercised one PDF and multiple PDFs in one submission. Separate parser tests cover Amazon, generic and Webstaurant layouts, unrelated text, explicit or missing expected dates, and invalid PDF rejection. The Webstaurant fixture persists 3 cases × 12 units with no fabricated receipt. Linux startup smoke verified two supplier PDF requests and workbook handling, including three malformed workbook rejections. Manual ordering passed at the common employee/admin handler. Exact unmatched correction UI, duplicate PDF reimport behavior, every supplier template, and physical printing remain open.
- **Receiving.** The standalone HTTP comparison exercised create, edit, invalid time rejection, valid receipt, repeated identical receipt, restart, undo and delete. Both versions recorded three packages and 11 units per package after the correction, or 33 units. The stores preserved the receipt note across restart and retained independent bulk-package data during the receiving sequence. The order receive route marks a line received and retains its package count. An independent partial-receipt ledger was not observed in that route. Storage conversion fixtures separately cover original receipt quantities, credit once, partial consumption, replenishment, source-room moves and rollback.
- **Bulk Inventory Locations.** Transaction fixtures verify location creation and rename, duplicate name rejection, multiple instances with independent notes, keyword and definition search, split, duplicate, archive, notes and stale-movement rollback. Baseline and candidate HTTP runs also matched for persistent inventory identity, notes and movement history after restart. The registered location handler exposes creation and rename. Existing instance archive behavior is covered.
- **Current Packages.** Transaction fixtures verify import history, parent creation, lineage, quantity replacement, retirement, reactivation, explicit overrides, stale import rollback, and employee/admin boundaries. Manual removal is represented by the supported classification/import retirement behavior. The print control is present. Print output, every browser filter combination, and restart after a real workbook confirmation were not separately exercised.
- **Delivery Assignments.** Workbook tests cover dates, drivers, van, departures, arrivals, multiple stops, and persistent date replacement. The HTTP comparison verified a driver card with van, departure and arrival, a date change, stale edit rejection, and persistence after restart. Swag and New are card flags. The reviewed routes expose no standalone completion action or dedicated print/export.
- Revisit and refresh checks on Operations Overview measured both SQLite connections with `PRAGMA data_version`; the synthetic read sequence did not change either. Full before/after snapshots for every inventory import and print action remain outstanding.

## Calculator comparisons

The test executes both Git revisions’ JavaScript against identical inputs, verifies pH field markup and defaults, and compares reset behavior and linked Quantity Calculator totals. The browser also exercises calculator controls on a narrow phone viewport. Browser print, physical touch use and a separate long-running saved preference migration were outside this check.

For Shooters pH the inputs are high-batch grams, high percent, low-batch grams, low percent, citric solution grams, and citrate solution grams. The two outputs below are additions in grams. Each recipe’s water and solute split is also compared.

| Inputs in field order | Baseline high / low | Candidate high / low |
| --- | --- | --- |
| 90091.5, 1.37, 12000, 0.67, 1200, 2500 | 1234.25 / 80.4 | 1234.25 / 80.4 |
| 100, 0.005, 0, 2, 2.555, 0.01 | 0.01 / 0 | 0.01 / 0 |
| -100, 2, nonnumeric, 4, -1, Infinity | 0 / 0 | 0 / 0 |
| 999999.9, 99.99, 0.1, 0.01, 99999, 12.345 | 999899.9 / 0 | 999899.9 / 0 |
| All empty | 0 / 0 | 0 / 0 |

For the first pH row the recipe output equals 1080 g water plus 120 g citric acid, and 2250 g water plus 250 g sodium citrate, in both versions.

| Quantity Calculator inputs, factor × count | Baseline total | Candidate total |
| --- | --- | --- |
| All 15 configured factors × 2 | 17247.2 | 17247.2 |
| 12.6 × 3.5, 100 × 0, 40 × blank | 44.1 | 44.1 |
| 168 × invalid, 50 × Infinity, 1 × -1 | -1 | -1 |
| 1 × 1000000, 12.6 × 0.125 | 1000001.575 | 1000001.575 |
| Reset | 0, one blank row | 0, one blank row |

## Manufacturing, labor, calendar and publication

- **Integrated Linux workflow.** Reviewed synthetic historical timing, approved a published profile, and produced a 16-person-hour forecast with 1 hour of setup, 1000 and 250 separate finished output quantities, and piece-based labor. Capacity showed 133 available hours and 16 scheduled hours on the cook date. Approximately 4 finalized person-hours yielded about 25% expected progress while one approved milestone represented 6.25% confirmed labor-weighted progress. Reviewed remaining labor was 13 hours. Completion of all five requirements was explicit. Friday-to-Monday movement preserved the original forecast, original cook date, confirmed progress and person-hours.
- **Employee sessions and detailed timing.** Browser and service tests jointly cover omitted phases and tasks, optional phase changes, same-product batch selection, older work, reload, pause/resume, switch, finish, cross-location warning, and concurrent/replayed requests. Multiple employees sum person-hours separately from provisional open work. Pauses and linked detail are excluded from batch active labor totals. Standalone detail, linked detail, overlap review, adjustments, filters and CSV were exercised. Every intermittent mobile network interruption and eventual retry path was not exercised on hardware.
- **Progress and scheduling.** Service tests cover stable identifiers, explicit checklist evidence and idempotence, independent downstream allocations, capacity-aware drafts, requirement revisions, partial progress, closure, prerequisite warnings, and legacy uncertainty. The Friday-to-Monday move also ran with shared publication unavailable. The pending dates survived restart and published on recovery. A subsequent cancellation published successfully. Fixture-level consumer contract checks cover protected production evidence and stale replays.
- **Labor review.** The browser visited all three destinations and used distinct correction, timing review, and attribution actions. Source evidence and batch labor separation are covered by the automated tests. Batch Checklist History remains separately accessible.
- **Overview.** Browser and service tests verify the landing page, Central work date, status distinctions, contextual navigation, isolated loading and failure, publication indicators and read-only access. Scheduled demand uses dated work allocations and reviewed forecasts. A batch’s full forecast is not automatically credited to each day. Capacity, activity and outstanding read models have separate tests.

## Local volume and concurrency

macOS ARM64, Node 24.14.1, local file-backed databases. The harness used 24,000 timing records across 1,095 days, 730 legacy schedule dates with one cook each, and 600 manual orders per revision. Each row reports first request, warm median and nearest-rank p95 of 12 sequential warm samples, then uncompressed response bytes. The workload included 11 concurrent reads and one synthetic order write. The write was verified by committed row count.

| Endpoint or measurement | Baseline | Candidate |
| --- | --- | --- |
| Startup to first ready response | 350 ms | 349 ms |
| Mixed 12-request wall time | 590 ms | 476 ms |
| Detailed Timing History | 173 / 146 / 196 ms, 6,497,910 B | 159 / 145 / 203 ms, 6,497,910 B |
| Flagged review | 136 / 136 / 143 ms, 2 B | 151 / 134 / 144 ms, 2 B |
| Concern review | 1 / 1 / 1 ms, 2 B | 2 / 1 / 2 ms, 2 B |
| Calendar range | 1 / 0 / 3 ms, 3,235 B | 1 / 0 / 1 ms, 3,235 B |
| Ordered Items | 7 / 7 / 8 ms, 389,077 B | 8 / 7 / 8 ms, 389,077 B |
| Outstanding Production range | 5 / 3 / 4 ms, 44 B | 5 / 4 / 5 ms, 44 B |
| Capacity & Forecasts range | 12 / 10 / 11 ms, 127,207 B | 16 / 17 / 21 ms, 127,858 B |
| Batch Sessions range | 1 / 0 / 1 ms, 332 B | 1 / 0 / 1 ms, 332 B |
| Bulk instances | 1 / 0 / 1 ms, 2 B | 1 / 0 / 1 ms, 2 B |
| Overview production, activity, capacity, publication | New in redesign | 5 / 6 / 7 ms (250 B), 2 / 1 / 1 ms (128 B), 5 / 6 / 8 ms (330 B), 1 / 1 / 1 ms (82 B) |

`/admin/entries` retrieves all finalized history and returns about 6.5 MB in both revisions. The flagged query still did substantial work for an empty result. These are pre-existing scaling limitations. The short local run above showed a 7 ms increase in capacity median. Both revisions measured 10 ms on a subsequent run, which leaves the original difference inconclusive. The standalone benchmark lacks dense sessions, checklist observations, forecasts, review records, and inventory instances at scale. It also omits timed imports/exports, browser render timings and concurrent session/checklist writes. This is partial coverage of the production-volume requirement and provides no hosted latency or contention assurance.

## Deployment, navigation, PWA and Linux

- **Illinois primary, New York legacy split and New York legacy single.** All three local Chromium/browser runs passed authentication, branding and navigation checks with independent fixture databases. Legacy batch/calendar access continues with absent permanent identities. The binding tests exercise correct and invalid locations, swapped targets and failure before provider initialization. Connected Apps destinations and switching prompts were checked without connecting to live planning applications.
- **Accessibility and responsive views.** Browser checks cover desktop and narrow phone navigation, drawers, Escape, context, scrolling, window history, refresh, calendar print mode and CSV. A full tablet matrix, assistive technology, physical printing and inspection of every print layout are open.
- **PWA.** Both manifests, existing scope/install identity, local install controls, service-worker update behavior, application cache ownership, and network handling of protected requests were checked by the browser and service-worker fixtures. Physical install and upgrades remain open.
- **Linux.** Debian 12, linux/amd64, Node 24.14.1 in Docker on the ARM Mac. Clean `npm ci` with lifecycle scripts, native SQLite installation, the Render-equivalent `npm install` and `npm start`, local fallback and split primary startup, synthetic workbook/PDF imports and simulated publication recovery passed. The package lock checksum before and after the Render-style install was `86ead9b26acb20f4960f8826f0a868a02be498fb3cf470f618b4ee45e8d4edd7`. The initial archive lacked the calculator baseline, and an older external workflow fixture allowed an accidental weekend target. Supplied the baseline read-only and anchored the reschedule scenario on Friday. No application behavior needed correction in either case.
- **Automated tests.** 165/165 on macOS and Linux, 16/16 calculation fixtures in separate focused runs. Three local browser modes passed. The historical equipment fixture passed.
- **Audit.** Both Linux audits now report 11 entries (2 low, 5 moderate, 3 high, 1 critical), up from 10. The new moderate entry is `semver@7.7.4`, shared by the unchanged baseline lockfile and native installation tooling. The advisory requires untrusted input to a range parser. The application routes do not directly parse user-supplied semver ranges. The patched 7.x release is 7.8.6. The prior SQLite installation-chain exposure persists, and npm’s proposed SQLite major jump requires separate compatibility review. The prior approval covers the previous findings only. Review and explicitly disposition the new advisory and current tar advisory set before release. [Semver advisory](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)

## Release disposition and owner acceptance

**Hold release approval.** Local verification found no confirmed application regression requiring a source correction. The unbounded history response and costly review scan predate the redesign. The remaining gaps prevent unconditional rollout.

| Classification | Required follow-up |
| --- | --- |
| Release blocker | Complete the dense production-volume workload with sessions, forecasts, allocations, evidence and mixed production writes. Close the remaining inventory transaction gaps, especially unmatched/duplicate import and operational print paths. |
| Requires owner acceptance | Disposition the new semver advisory and any changes to the tar advisory set. Review the staged physical-device checks and performance observations. |
| Requires production-specific verification | Verify both Render revisions, deployment bindings and own database destinations without revealing credentials, intended authority modes, and New York’s current migration state. Confirm shared calendar consumers, actor permissions, startup logs, and real service performance in the approved deployment window. |
| Non-blocking future improvement | Consider pagination or bounded date ranges for historical timing and inspect SQL cost for flagged review separately. |

### Physical-device checklist

1. On iPhone Safari, sign into each permitted portal, check the permanent location title and color, open and dismiss the drawer, and reach all primary controls with the on-screen keyboard open.
2. Upgrade an existing home-screen installation and install fresh. Confirm identity, scope, refresh, sign-in, a version update, and handling of a temporary offline or interrupted save without losing or duplicating work.
3. In a separately authorized acceptance environment, start, pause, reload and resume an employee session. Confirm active status elsewhere, the location-switch warning, and final recorded labor. Check that a manual checklist action is the completion signal.
4. On desktop and a tablet, check deep links, Back and Forward, keyboard focus and dialog dismissal. Print the calendar, room inventory and package list; check page breaks and clipped fields. Export and open historical timing CSV.
5. Repeat representative calculator inputs and reset, then exercise invoice selection, receiving, bulk move, package workbook confirmation and delivery date navigation on touch hardware under a separately approved transaction scope.

Browser previews were generated under `/private/tmp/mt-stage6-previews` and are outside Git. Reproduce with `tests/browser/application-shell.cjs`, providing local Chromium and Playwright via `CHROME_BIN` and `PLAYWRIGHT_MODULE`. Run `tests/browser/integrated-operations.cjs` with `STAGE6_BASELINE_DIR` pointing to a local archive of the approved baseline. Run the calculator fixtures with `CALCULATOR_REPORT=1` to print actual inputs and outputs, and `CALCULATOR_BASELINE_DIR` when the comparison source is supplied separately from Git. The Stage 6 checkpoint includes this report and those two test files.
