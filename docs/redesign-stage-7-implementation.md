# Manufacturing Tracker Stage 7 implementation and verification

December 17, 2026, Central Time. This work began on `bulk-inventory-locations` at `5f9311b71105d7c3cc0f524a7bc89ed1d40b6d79`. The starting suite passed 165 of 165 tests. The previously modified tracked `.DS_Store` is outside the Stage 7 changes. The tested application checkpoint is `6e99748e4099066f84d229696f28749c3bdffdcc`. Stage 7F records verification and preview preparation in a documentation-only checkpoint. Production release remains on hold.

| Stage | Local checkpoint | Scope |
| --- | --- | --- |
| 7A | `855dc90` | Ordered Items and Receiving naming and Illinois Tools navigation |
| 7B | `21d746b` | Structured availability and date-range absences |
| 7C | `f3e66f0` | Ordered versioned task assignment workflow |
| 7D | `979c890` | Sequential checklist confirmation and durable audit synchronization |
| 7E | `6e99748` | Employee Daily Labor Overview |
| 7F | Commit containing this report | Integrated verification and owner handoff |

## Corrections

### AT-001 Employee Availability

`public/production-capacity.js` provides AM/PM quarter-hour choices, an explicit scheduled day off, multiple shifts, a next-day option, and shift duration. Existing off-increment values appear as additional options and retain their stored precision. A 0–240 minute total break selector uses 10-minute steps. Exact intervals, recurring effective dates, schedule copies, commitments, and advanced single-date exceptions remain supported.

`server/production-availability.js` and `server/production-capacity.js` reuse the existing Central Time evaluation and versioned availability events. Full-day absence ranges add date-specific revisions and can be cleared while retaining the recurring schedule and other saved exception fields. The reason is optional and admin-only. An 8.5-hour day with a 30-minute break shows 8 scheduled working hours, an 8-hour absence deduction and zero available. A duration alone cannot place the break on one side of midnight or establish overlap with a commitment or other deduction. When that uncertainty affects the result, the display requests timed break information. No SQL schema changes or labor-session edits were needed.

### AT-002 Production Requirements

`public/production-requirements.js` and `server/production-requirements.js` provide product search, the existing task library, assignment actions, up/down ordering, and a single save. Rates use the existing eligible weighted historical candidate calculation. Missing exact data shows No data available. An unconfirmed quantity basis is identified as such. Reviewed forecast rates appear separately, and historical samples cannot replace approvals. Save can proceed without rates or conversions. Missing required information remains visible as incomplete.

A save writes a new effective version and audit event. Retained requirements keep their permanent IDs, settings and approvals. Historical versions, timing rows and saved forecast snapshots stay intact. The batch checklist follows the saved forecast snapshot, including its ordered, applicable requirement rows. Batches with no usable snapshot retain existing calendar checklist access. Configuring a task list alone does not create a dated forecast snapshot. Advanced Settings retains explicit approvals, conversion controls and the existing version workflow. No new task catalog or schema was added.

### AT-003 Sequential checklist and audit recovery

`public/production-progress.js` and `server/outstanding-production.js` distinguish Completed, Ready and Pending based on the saved applicable sequence. Approximate progress remains visible and does not count as confirmed. Selecting a Pending requirement opens a dialog listing its incomplete preceding required tasks. Cancel makes no changes. Confirm writes only those required tasks and the selected task. Optional work can still be selected individually. The server rechecks the submitted sequence, current calendar revision, selected batch, planned inclusion, and exact preceding-task set. A conflicting confirmation returns a refresh request. Identical accepted requests can be replayed. Existing legacy checklist reversal and administrative review actions remain available.

The additive table `production_checklist_receipts` stores location, batch, applicable profile and forecast snapshot, requirement IDs, original employee and UTC timestamp, selected requirement, preceding requirements, and operation identifier. `server/calendar-store.js` commits the checklist calendar revision and authoritative receipt together. The receipt is used by the progress model while delivery is pending. Existing validated calendar links receive their checklist observations. Unlinked requirements use the receipt as completion evidence. Remaining labor comes from the existing progress engine, and confirmation never creates work durations, session records, or detailed timer rows.

| Configuration | Persistence and recovery |
| --- | --- |
| Illinois primary | One primary transaction stores calendar changes, the receipt, linked observations, and the existing shared calendar publication request. The shared planner publication process remains separate. |
| New York legacy single-store | One transaction stores calendar changes, the receipt and observations in the common database. |
| New York legacy split-calendar | A transaction in the authoritative calendar database stores calendar changes and the receipt. The independent checklist audit retry in `server/checklist-confirmations.js` copies the receipt and observations to primary. The location and operation key prevent duplicates. A retry after a committed primary write marks delivery without writing observations again. Original timestamps survive restart and delayed delivery. |

The split path is a compatibility solution for the existing New York topology. It adds no authority migration. Pending receipts and attempted failures appear in admin Operations Overview and `/admin/checklist-audit-status`. The batch detail admin endpoint includes receipt history. Employees see the same confirmation flow without technical delivery status. A request still needs readable employee and forecast evidence to validate an action. A primary write failure after the calendar commit does not undo the confirmed result.

### AT-004 Ordered Items and Receiving

The workspace label, headings, administrator shortcut and applicable administration copy use the new name. The underlying section keys, URLs, PDF workflows, receiving and inventory permissions remain compatible. The integrated browser comparison covered single/multi-PDF submissions, baseline reimport, invoice corrections, storage, package history, delivery and print/export controls.

### AT-005 Tools navigation

Illinois desktop and mobile navigation show a flat Tools heading with pH Calculator. The detailed timer and Quantity Calculator ordinary entries and Illinois tracking shortcut are hidden. Existing bookmarks and code still work. New York retains its existing tool availability. Admin timing history and review remain visible. No calculator, timer or history calculations changed.

### AT-006 Employee Daily Labor Overview

The read-only `GET /daily-labor-overview` serves signed-in employees and exposes only the current location's team-level totals. `server/daily-labor-overview.js` projects the existing capacity, progress and activity services. It uses the same Central operating date as the administrator views. It shows known dated work and deductions, available hours, and a shortage or surplus only when appropriate. Earlier batches with work allocated today are included. The full multi-day forecast is not charged to one date. Finalized hours and confirmed requirement counts are separate. Reviewed remaining estimates are shown only where a dated allocation can support them. Remaining shift availability is unavailable because the daily pool and actual session hours do not establish it. The mobile-compatible view refreshes on demand, on visibility return and every 30 seconds while active. Individual staff details and absence reasons are excluded.

## Verification

- Final macOS and Linux automated suites passed 170 of 170 tests each, with zero failed or skipped. This adds five regression cases covering duration breaks, absence ranges, ordered assignment versions, split receipt rollback and restart/retry, and sanitized employee labor summaries.
- All 16 independent calculation fixtures and both calculator equivalence tests passed.
- Chromium desktop and narrow mobile regression passed Illinois primary, New York legacy split and New York legacy single-store. Targeted browser transactions passed structured availability and task assignment. A second three-mode checklist test verified cancel, optional and later task exclusion, per-batch state, stale concurrent requests, replay, current progress and remaining labor while the primary audit copy was blocked, original employee/time, and restart recovery. The fault injection blocked audit delivery writes while reads remained available. It exercised the same recovery path as a failed primary transaction.
- Invoice, inventory, package, delivery, and browser print/CSV comparisons passed. Physical iPhone, installed-app upgrades and physical printing remain manual checks.
- Debian 12 Linux x86_64 on Node 24.14.1 passed clean `npm ci`, Render-equivalent `npm install` and disposable `npm start`. Both install lockfile checksums matched the approved checkpoint.
- The manifest and lockfile are unchanged. Linux install and production audit report 10 existing findings (2 low, 4 moderate, 3 high, 1 critical) in the SQLite install chain. Functional acceptance is separate from security-risk acceptance.
- No production databases, services, credentials, infrastructure or deployment branches were modified. Nothing was pushed or deployed.

## Owner preview

The [Stage 7 acceptance guide](redesign-stage-7-owner-acceptance-guide.md) contains links, codes, sample data, and reset instructions. The new preview uses port 38777. The earlier port 38776 preview and its original reset scenario were left in place. Its current primary and shared synthetic data were independently snapshotted and both copies passed SQLite integrity checks. The new preview is at the tested application checkpoint above. Release remains on hold pending the next owner walkthrough.
