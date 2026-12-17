# Manufacturing Tracker Stage 7G implementation and verification

December 17, 2026, Central Time. Work began on `bulk-inventory-locations` at `005603e4859d72fc877d604d785bb35c58e0ffcb`. The final application checkpoint is `f65474fe4c19128ab48f2ad5315fc6951869c041` on the same branch. The Stage 7G.6 checkpoint contains this report and the acceptance guide. The unrelated tracked `.DS_Store` change remains outside all checkpoints.

| Stage | Local checkpoint | Scope |
| --- | --- | --- |
| 7G.1 | `02c7a7e` | Responsive workspaces |
| 7G.2 | `483b284` | Labor review and daily staffing |
| 7G.3 | `7058098` | Inventory search |
| 7G.4 | `85a3a97` | Performance and data readiness |
| 7G.5 | `f65474f` | Administrative checklist and history |
| 7G.6 | Commit containing this report | Integrated verification and owner handoff |

## AT-008 Labor Review

`public/production-labor-admin.js` and `server/production-labor.js` show the flagged reason and identifiable overlapping sessions. The correction editor displays operating Central Time, converts to UTC for persistence, and previews duration using the existing pause records. An ambiguous local time or nonexistent time requires resolution. The server recalculates overlap and records a versioned correction with its reason. The original clock history survives. Automated checks covered DST gaps and folds, overnight correction, pause deduction, and review revalidation. Browser checks exercised the correction editor with a pending synthetic session. Multiple simultaneous overlaps and every correction form permutation were outside the browser matrix.

## AT-009 Daily Labor Roster

`public/production-capacity.js` adds a Daily Labor Roster in Capacity & Forecasts and `public/operations-overview.js` links to it. The roster uses existing versioned availability exceptions for Working, Absent, and Driving, including full, half, and custom lengths. Full-day driving uses working time after established deductions. Half-day derives from the scheduled working day. Custom duration uses quarter-hour increments. Deductions cannot exceed known available hours. The same server-side availability model feeds administrator capacity and employee Daily Labor Overview. The employee view excludes names and absence reasons. No timer sessions or past recorded hours are rewritten. Automated and synthetic fixture checks validated full, half, custom, absence and current shortage totals. Browser regression verified the roster and navigation in three configurations. The owner guide covers date changes and save workflows.

## AT-010 Production Performance

`public/production-progress.js`, `server/production-performance.js` and `server/outstanding-production.js` add cook-date presets and filters, active work cards, comparable completed batch totals, and contributing batches. Variance is finalized person-seconds minus the latest eligible estimate. Percentage variance divides the same-cohort variance by its summed estimated time. An unavailable or zero denominator produces an unavailable percentage. Finalized labor awaiting review and unresolved forecasts are identified separately. Active cards distinguish expected labor-based progress, confirmed labor-weighted progress, and estimated remaining work. Historical trend detail is limited to comparable profiles and quantities and shows finalized seconds per compatible unit. Original and revised forecasts and technical reports remain available. The comparison uses the current scheduled cook date in Central Time. The automated rollup test and existing comparison fixtures cover eligibility and aggregation. Browser testing covered primary and advanced filters, presets, the fixture batch, and narrow-screen layout. The browser test does not individually assert every reporting filter or chart variation.

## AT-011 Responsive Workspaces

`public/application-shell.css` adjusts grid minimums, wrapping, upload controls and modal sizing while retaining fields and controls. Populated Ordered Items and Receiving and Catalog & Task Rates passed at 11 viewport widths, including 375, 390, 768, 1024, 1280, and 1440 pixels. Long names, dense forms, and navigation were included. The new inventory modal and analytics received targeted mobile checks. Chromium desktop and mobile checks ran against the three database configurations. Physical browser and hardware acceptance remains pending.

## AT-012 Received Items & Storage Search

`public/storage-locations.js`, `public/admin.html`, and the existing storage route in `server.js` use the current-location projection. Search matches partial, case-insensitive product, source description, mapping, notes, classification, and available supplier text. The modal groups each record under its current location and preserves the reported unit and quantity for each line. View in Location opens and focuses the matching stock. A synthetic receipt transferred across rooms and a manual record both appeared under the correct rooms. Browser checks covered blank protection through the required form field, partial keyword and supplier matches, unclassified stock, no results, and closing and navigating the modal. Production inventory data was outside verification.

## AT-013 Production Data Readiness

`public/production-readiness.js`, `server/production-readiness.js` and `server/production-requirements.js` add a current-profile management view, per-product readiness and requirement details, issue filters, and navigation to corrective workspaces. Readiness uses the reviewed process, approved rates, forecast inputs and conversions. Historic timing evidence can support review. An approved rate can be available even when no exact timer history exists. Products with unassigned tasks are distinct from partially configured products. Technical diagnostics, historical date filters, and CSV remain under Advanced Data Diagnostics. Browser testing covered product search, advanced access and CSV control visibility. The existing diagnostic tests cover timing, rejected rows and missing evidence. The browser did not independently verify every diagnostic category, CSV contents, or large production datasets.

## AT-014 Unified administrative checklist

The [architecture assessment](stage-7g-checklist-architecture.md) records the relationships reviewed before changing the workflow. `public/production-progress.js` shares the sequence renderer and confirmation dialog. Today's Production and Outstanding Production expose the same approved requirement sequence. `server/outstanding-production.js` routes authenticated administrator confirmations through the same calendar-revision check and receipt writer used by the employee portal. The receipt's existing JSON payload also identifies an administrative action. Version, employee and original confirmation time persist in the same receipt. Confirming work creates no labor sessions.

A later task identifies the preceding incomplete requirements before confirmation. Mark All lists the remaining eligible required manufacturing tasks and excludes optional work and the separately identified final Metrc count. The server compares the exact list and revisions before committing. The existing Outstanding Production review form remains the correction path with a required reason. Reviewed links control duplication in Today's Production. Legacy generic milestones and separate regulatory milestones remain accessible. Production Completion History retains the existing bookmark, searchable historical calendar milestones and read-only production confirmation and correction details. Unmapped legacy evidence stays in its original form. No historical completion was inferred from a generic milestone.

Illinois primary commits authoritative checklist changes and receipt together, while shared planning publication uses its own queue. New York single-store commits to the common database. New York split commits both changes to the authoritative calendar and reuses the durable, idempotent audit delivery to the labor database. The workflows use the same endpoint logic and renderer across all three configurations. This stage required no schema migration, authority migration, or historical rewrite.

The administrator browser fixture verified permissions, Pending, earlier tasks in the dialog, cancellation, Mark All, exclusion of optional tasks, shared employee state, actor attribution, and read-only history across all three configurations. Existing checklist regressions verified concurrency, replay, original timestamps, remaining work with pending audit delivery, and restart recovery. The separate regulatory path, administrative correction process, and physical phone workflow merit owner walkthrough. A total loss of readable labor-side employee or forecast data can still prevent initial validation in legacy split mode.

## Integrated verification and security

- Starting automated baseline was 170/170. Final macOS and Debian Linux suites passed 173/173, with zero failures or skips. Three new automated tests cover correction duration and Central Time, daily staffing arithmetic, and performance rollup. Targeted browser regressions are separate from that total.
- All 16 independent labor calculation fixtures and both calculator equivalence checks passed. Existing calendar authority, verification, availability, forecast versions, audit, authentication and location isolation suites passed.
- Chromium shell and checklist checks passed Illinois primary, New York split, and New York single-store. Focused responsive, inventory-search, and analytics browser checks passed. The synthetic browser integration comparison matched baseline ordering, receiving, delivery, and bulk inventory transactions.
- Debian 12 x86_64 with Node 24.14.1 passed clean `npm ci` with lifecycle scripts, a native SQLite query, a separate Render-style `npm install`, and `npm start` at the application SHA above. Synthetic admin login and calendar read passed. The first smoke call lacked required date parameters. The corrected smoke request passed.
- The package manifest and lockfile are unchanged. Both audit modes reported the same ten existing findings (2 low, 4 moderate, 3 high, 1 critical) in the SQLite installation chain. No dependency upgrades were made. Functional verification does not constitute approval of the unresolved findings.
- Physical iPhone, installed-app upgrade, physical printing, hosted database behavior, and owner acceptance are pending. The tests used disposable synthetic data and did not simulate every possible manual interaction.

## Preview and release status

The original preview is still serving the original build `6e99748e4099066f84d229696f28749c3bdffdcc` on port 38777. The original processes, source and synthetic databases were left intact during Stage 7G. The prepared candidate is `/private/tmp/manufacturing-tracker-stage7g.rnKLZr`, with activation planned on port 38778 after owner approval. Its seed and reset snapshot creation passed in a different disposable loopback-only test instance. The candidate itself remains inactive.

The [owner acceptance guide](redesign-stage-7g-owner-acceptance-guide.md) contains the separate walkthrough and activation steps. No production data, infrastructure, deployment settings or remote Git branches were modified. Production release remains on hold.
