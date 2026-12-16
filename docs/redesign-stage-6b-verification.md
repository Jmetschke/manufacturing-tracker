# Manufacturing Tracker Stage 6B verification

The final tested Stage 6B verification checkpoint is `47ac3e298fce8b5e6fd7c60be2d281f3aade9af4` on `bulk-inventory-locations`. Its working tree was clean. The subsequent documentation commit records these results and leaves the tested source and dependencies intact.

December 16, 2026, Central Time. Received the complete brief, including the closing marker. Began on the clean `bulk-inventory-locations` tree at final Stage 6 checkpoint `cac240020a6365516083c1402fa7c99a379dc879`. The Stage 6 starting commit was `ecd0a78b821c74a48f5439e3267b8ede9656490d`. The comparison baseline was `5e8c8d80fcabee8f905c8f538f6a96d58f1cdd3c`. Existing Stage 6 results remain in [the Stage 6 report](redesign-stage-6-verification.md).

**Disposition: hold production release pending approval of the tested semver update or explicit acceptance of the current advisory set, and the owner and deployment checks below.** Stage 6B exercised the main local transaction, printing, production-volume and concurrency gaps. It used disposable synthetic stores. Both live services and their credentials, databases, migrations and settings were outside the test scope.

## Invoice, receiving, inventory and logistics

| Workflow | Verification and result |
| --- | --- |
| Invoice import and duplicate reimport | Both revisions received four requests containing three distinct PDF fixtures. Repeating the exact first PDF created a distinct ID under both revisions. All four initial rows had 3 packages × 4 units. Confirmed normalized database rows matched. The final shell regression also selected one PDF and then two PDFs in a single browser submission. The interface sends one request per PDF. |
| Unmatched invoice and correction | Both revisions exposed the original supplier and description in the unmatched review. Creating a standard item and mapping the invoice alias removed the unmatched relationship without rewriting order rows. Corrected one line to 5 packages × 6 units, checked the unchanged original description, and restarted to confirm the corrected line and mapping. Alias and order snapshots matched baseline. Matching and correction use the original vendor description even when the displayed order description changes. The item-mapping transaction was verified through the existing API. |
| Receiving and storage | The administrator opened Inventory intake through Operations Overview, entered a new receipt, and assigned Production Storage. The order retained 4 cartons × 12. A storage quantity correction changed the stored balance to 3 cartons × 12 while retaining the original receipt. The balance survived restart and appeared in the printed room inventory. The integrated baseline comparison also repeated rejected time input, accepted receipt, repeated save, undo and deletion. The receive route has no independent partial-receipt ledger. |
| Bulk Inventory Locations | Desktop Chromium created and renamed shelves, made two cards for the same item with separate notes, edited a card’s quantity and moved it with a pointer drag to the other shelf. The same card and quantity survived restart. The movement audit recorded the destination. An employee using the touch-emulated portal located the item through the picker and edited the preserved note. Keyword search and rejected stale writes also passed in the integrated comparison. The employee and administrator retained existing edit access. There is no supported location delete action in this flow. |
| Current Packages | An actual synthetic XLSX uploaded via the admin UI classified one master (600 ea) and one split child (25 ea). The preview did not write; confirmation inserted two package records and one import. Exercised tag search combined with classification and inactive filters, lineage, changing the child to Ignored, and historical import selection. The employee was refused admin routes, had no file input, and saw the parent after restart. The database retained three history records. |
| Delivery Assignments | Browser cards saved two synthetic drivers on consecutive dates with vans, departure and stop times. Previous and Next exposed the expected dates. The baseline HTTP test separately verifies edits, stale revisions and restart. Stage 6 verified workbook replacement and past preservation. The current delivery interface has no separate completion, print or export action. |

Existing Ordered Items import summaries, correction and receipt reporting were exercised. The source audit did not identify a dedicated Ordered Items PDF print/download report. Physical touch gestures and physical printers remain outside the browser tests.

## Print and export artifacts

Chromium generated PDF files through the application print-preparation paths where supported. The test inspected extracted text and checked that window print controls did not appear in the popup PDFs. Representative pages were also rasterized for visual review. Calendar mode returned to its normal layout after the simulated afterprint event.

| Output | Observations |
| --- | --- |
| Production Calendar | Range and synthetic cook names/quantities were present, including 500 and 250 units. Main navigation was absent. The small weekend columns and inline editing controls reduce readability. The baseline PDF also included Move Cook and Edit controls and the same narrow weekend columns. This predates the redesign. |
| Today’s Production | The browser’s generic print captured the date, counts, and batch cards. It includes operational inputs and controls and can break cards across pages. No dedicated Today’s Production print action was found. |
| Historical task rates | The report contained the seeded 60 pieces, two minutes, 2 sec/unit and 1,800 units/hour. It retained transfer data, all visible summary columns and no navigation. |
| Room inventory | The fixture appeared in Production Storage with 3 packages, 12 items per package, December 14 receipt date and the intake note. The unclassified item appeared on the room’s continuation page. The four-category layout and room page labels were visible. |
| Current Packages | All six columns appeared on the pull list. The 600-each master, location and expiration date printed. The split child and toolbar were absent. |
| Historical CSV | Header and row confirmed, including synthetic employee, item, task, 60 pieces, 120 seconds and the 2 sec/unit value. |

The print samples exercise known fixture values, normal-length data and a room continuation page. They do not establish clipping behavior for all long real records, printer settings, large calendar ranges, or print destinations. Historical concern-report printing and every import/export variant were outside the targeted print run.

## Dense dataset and performance

Measurements used macOS ARM64 with Node 24.14.1 and local file-backed SQLite/LibSQL. The seeded candidate included 24,000 timing rows across about three years, 1,051 calendar dates, 1,049 generated permanent task IDs, 2,100 sessions (2,098 finalized, 1 running, 1 paused), 4,196 activity events, 2 profile versions (1 published, 1 archived), 1,050 forecast snapshots, 1,049 downstream allocations, 349 historical checklist observations, 1,050 work reviews, 108 availability rules and absences across 12 employees, 900 orders (450 received), 480 bulk inventory instances in 12 locations, 320 current package masters, and 280 delivery cards. Historic sessions include 56 flagged for review. Each generated historical cook uses one representative product, a 250-piece batch with the same approved rate structure, and two employee sessions. The active-day fixtures add two calendar dates, one forecast and one review to the candidate. The other counts match the baseline. SQL seeding covered volume. The live synthetic interactions and published approval template went through actual application APIs.

One first request and 12 sequential warm samples per endpoint. Each cell is first / warm median / nearest-rank p95 in milliseconds, followed by response bytes. The baseline used Node HTTP fetch and the candidate used Playwright’s request client, so this is a directional comparison. The calendar and board also include the additional current-day fixtures described above. These samples do not establish hosted Turso or Render performance.

| Endpoint | Baseline | Candidate |
| --- | --- | --- |
| Calendar date range | 4 / 1 / 2 ms, 6,579 B | 30 / 1 / 3 ms, 7,242 B |
| Outstanding Production | 61 / 36 / 75 ms, 45,008 B | 57 / 37 / 56 ms, 51,273 B |
| Capacity & Forecasts | 39 / 36 / 55 ms, 104,861 B | 36 / 33 / 37 ms, 105,706 B |
| Batch Sessions | 7 / 2 / 3 ms, 23,030 B | 3 / 3 / 5 ms, 23,030 B |
| Detailed Timing History | 139 / 130 / 172 ms, 6,753,900 B | 135 / 130 / 156 ms, 6,753,900 B |
| Flagged timing review | 269 / 289 / 330 ms, 3,141,683 B | 281 / 277 / 292 ms, 3,141,683 B |
| Concern review | 2 / 1 / 2 ms, 2 B | 2 / 1 / 2 ms, 2 B |
| Bulk keyword search | 6 / 5 / 7 ms, 198,889 B | 10 / 5 / 6 ms, 198,889 B |
| Ordered Items | 11 / 10 / 10 ms, 588,277 B | 14 / 9 / 10 ms, 588,277 B |
| Current Packages | 3 / 2 / 3 ms, 113,225 B | 7 / 2 / 3 ms, 113,225 B |
| Delivery Assignments | 1 / 1 / 2 ms, 47,600 B | 2 / 1 / 1 ms, 47,600 B |
| Overview production | New in redesign | 58 / 35 / 43 ms, 1,506 B |
| Overview activity | New in redesign | 1 / 1 / 1 ms, 358 B |
| Overview capacity | New in redesign | 23 / 24 / 34 ms, 459 B |
| Overview publication | New in redesign | 1 / 0 / 1 ms, 98 B |

The detailed route still returns every finalized row. The flagged route selects all finalized, undismissed rows and computes then filters alert reasons in JavaScript. The 6.75 MB history payload and 3.14 MB flagged response appeared in both revisions. No capacity or flagged-review slowdown was observed in this run. The dense workload measured API response time through full body reads. There was no 12-sample browser render series or separate Today's Production render benchmark at dense volume. Workbook preview and CSV export were exercised in Chromium against focused sample data, with approximately 62–83 ms to show the workbook preview and 43–46 ms to save the one-row CSV in two runs.

## Concurrent production and data integrity

Four authenticated administrator readers and eight authenticated employee writers ran in the same wave. Reads covered the dashboard, calendar, capacity and flagged timing. Each worker began on the same permanent batch, retried an identical start ID, paused, resumed, switched to the earlier same-product batch and finished. One worker confirmed the reviewed checklist link and sent a duplicate, and another added an inventory location. The synthetic shared destination was unavailable for the production writes, then restored.

The wave took 521 ms. Across 61 timed requests including setup and recovery polling, median was 43 ms and p95 was 307 ms. There were zero unexpected request failures. The run produced 16 unique sessions, 8 for each permanent batch, and one attributed checklist observation for the confirmed batch. The original batch summed to 2,894 recorded active milliseconds, exactly matching the production result. Every new finished session reconciled elapsed time to active plus paused time. The short durations reflect an accelerated test. The shared publisher reported December 16 pending during the outage and returned to an empty queue approximately 2.1 seconds after the shared destination was restored. The emitted row contained the batch identity and excluded internal session evidence. Full-content fingerprints matched for 24,000 historical timing rows, earlier finished sessions and Current Packages records. The populated stores passed foreign-key checks after seeding. No production-scale hosted load or contention claim follows from these observations.

## Dependency security and proposed release decision

Both `npm audit` variants reported 11 findings in the current lockfile (2 low, 5 moderate, 3 high, 1 critical). A Debian 12 linux/amd64 Node 24.14.1 disposable copy resolved only `semver` from 7.7.4 to 7.8.6. The diff changed only its version, tarball URL and lock integrity. It needed no manifest, override or other dependency edit. Clean npm ci with lifecycle scripts, native SQLite 3.44.2, startup readiness, and all 165 tests passed. Both post-change audits fell to 10 (2 low, 4 moderate, 3 high, 1 critical). The working release lockfile still has 7.7.4.

| Package and locked version | Advisory and dependency path | Exposure and proposed remediation |
| --- | --- | --- |
| semver 7.7.4, moderate | GHSA-rfgr-cjwv-66j6, CVE-2026-137201. sqlite3 → node-gyp or prebuild-install → node-abi, and node-gyp → make-fetch-happen → cacache → @npmcli/fs. Also Twilio → jsonwebtoken. | Installation uses tool-selected versions. The runtime JWT helper compares the process version to fixed ranges. Application access uses its existing access-cookie code. No route input reaching vulnerable semver range parsing was identified. 7.8.6 satisfies all current parent ranges and passed the disposable check. Approve this isolated lockfile change, then rerun final release verification. |
| tar 6.2.1, critical aggregate | sqlite3 directly, through node-gyp, and through node-gyp → make-fetch-happen → cacache. The current advisory inventory follows. | Runs in the native install/download chain. PDF/XLSX upload parsers do not use this tar dependency. Malicious build archive exposure remains. 8.0.2 is the highest first fixed release among the reported ranges and exceeds the current ^6 parent ranges. A forced tar override can break build tooling. Prefer a separately reviewed native dependency/build change. A SQLite major upgrade was not applied or assumed to clear all advisories. |
| glob 7.2.3, moderate | GHSA-c6wh-w8c3-cv3g. sqlite3 → node-gyp, also via cacache and rimraf development tooling. | Install-path glob handling. The application does not use a user-controlled glob root on this path. 14.0.6 is patched and is outside the installed tooling’s major line. Evaluate with the native toolchain update. |
| @tootallnate/once 1.1.2, low | GHSA-vpq2-c234-7xj6. sqlite3 → node-gyp → make-fetch-happen → http-proxy-agent → @tootallnate/once. | Proxy/download installation chain. No route accepts the relevant proxy configuration. Patched in 2.0.1, which requires compatible proxy tooling. |
| sqlite3 5.1.7, node-gyp 8.4.1, cacache 15.3.0 | High aggregate findings inherited from the install tools above. | The hosted service uses Turso at runtime. Native fallback remains supported locally and ships in the default install. These entries require a compatible chain that clears the underlying issues. |
| @npmcli/move-file 1.1.2, make-fetch-happen 9.1.0, rimraf 3.0.2, http-proxy-agent 4.0.1 | Moderate and low inherited reports from the same cache, archive, glob, and proxy dependency chain. | The audit does not assign distinct direct advisories or a universal patched version to these parent findings. Treat the native install stack as a unit. Maintain trusted registry/binary sources and isolate build credentials and permissions. |

Official advisory references for the direct findings. [semver](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) · [glob](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) · [proxy dependency](https://github.com/advisories/GHSA-vpq2-c234-7xj6) · [tar critical archive overwrite](https://github.com/advisories/GHSA-34x7-hfp2-rc4v) · [tar resource exhaustion and 8.0.2](https://github.com/advisories/GHSA-7c32-79xj-j3jp).

The current tar entry combines 25 advisories. Release decisions should reflect the whole set even though npm reports a single critical package entry. The prior release summary does not list every advisory ID, so the advisory-by-advisory change since that audit remains unverified. The table records the npm audit’s returned ranges rather than claiming that ranges describe exposure through Manufacturing Tracker routes.

| Tar advisory | Audit affected range |
| --- | --- |
| GHSA-34x7-hfp2-rc4v | <7.5.7 |
| GHSA-8qq5-rm4j-mr97 | <=7.5.2 |
| GHSA-83g3-92jg-28cx | <7.5.8 |
| GHSA-qffp-2rhf-9h96 | <=7.5.9 |
| GHSA-9ppj-qmqm-q256 | <=7.5.10 |
| GHSA-r6q2-hw4h-h46w | <=7.5.3 |
| GHSA-vmf3-w455-68vh | <=7.5.15 |
| GHSA-w8wr-v893-vjvp | <=7.5.17 |
| GHSA-23hp-3jrh-7fpw | <=7.5.18 |
| GHSA-8x88-c5mf-7j5w | <=7.5.17 |
| GHSA-gvwx-54wh-qm9j | <=7.5.16 |
| GHSA-r292-9mhp-454m | <=7.5.20 |
| GHSA-mhqm-9wj8-w7r4 | <8.0.0 |
| GHSA-hqgx-p3r3-2cfg | <8.0.0 |
| GHSA-gvrf-jx37-rjv5 | <8.0.0 |
| GHSA-wpwg-r92p-fjjh | <8.0.0 |
| GHSA-qv2w-fc3h-pm27 | <8.0.0 |
| GHSA-mpg7-vg3p-wc3m | <8.0.0 |
| GHSA-ffhw-4r4q-5cwv | <8.0.0 |
| GHSA-7c32-79xj-j3jp | <8.0.2 |
| GHSA-xm6h-2993-3ch9 | <8.0.0 |
| GHSA-9hmx-4f52-v64x | <8.0.0 |
| GHSA-9239-v992-p74f | <8.0.0 |
| GHSA-5qxq-cgm8-6j7r | <8.0.0 |
| GHSA-343g-5v7x-x325 | <8.0.0 |

## Final regression results and release gates

- 165/165 automated tests, 16/16 independent calculation fixtures and 2/2 focused calculator baseline comparisons passed on macOS. The formulas, conversion factors, validation, defaults and resets remained unchanged. The full Chromium shell suite passed Illinois primary, New York legacy split and New York legacy single-store. The local integrated comparison passed. Linux startup and install in the semver trial supplement the prior Stage 6 Linux candidate run.
- The checkpoint contains only verification improvements. There were no application, schema, formula, business-rule, permission or dependency corrections. Test corrections handled the existing shell reload, vendor fixture shape, calendar date selection and multi-column PDF text extraction.
- **Release blocker:** Hold until the administrator approves incorporating the tested lockfile patch or explicitly dispositions the open semver finding and current installation-chain risk. Recheck actual candidate audits and verification after approval.
- **Requires owner acceptance:** Perform the physical-device checklist. Review calendar print density and existing Today’s Production browser printing, the supported supplier match controls, and the limits of synthetic volume and print testing.
- **Requires production-specific verification:** Validate each deployment’s branch/SHA, location binding and independent database destinations, Illinois primary marker/publication health, New York’s actual revision and authority mode, both connected consumers and authorized real-user acceptance. Establish hosted response time and contention only in an authorized window.
- **Non-blocking future improvement:** Track calendar print-only controls and narrow weekend columns, add wider real-world print sampling, and investigate bounded timing-history and flagged-review work separately. An independent partial-receipt model belongs in future inventory modernization.

## Physical-device acceptance checklist

1. On desktop use administrative navigation, Back and Forward, and revisit Operations Overview, Calendar, Labor and the inventory forms. Confirm the correct location and role.
2. On iPhone Safari reach employee production and inventory forms from the drawer. Try the on-screen keyboard in a long receipt, a bulk move, delivery day navigation and both calculators. Compare a known calculation and reset values.
3. On a disposable synthetic app start, pause, reload, resume and finish. Check the active-session indicator outside Production Tracking, retry after transient network loss, and verify the location-switch warning without transferring session data.
4. Test fresh and existing home-screen installs in a separately authorized secure-origin environment. Verify the location-specific icon/name, version update, preserved sign-in behavior, protected requests and reload recovery.
5. Review the sample PDFs and try one real printer run. Check scale and page breaks for Production Calendar, room inventory and Current Packages. Open the exported historical CSV.

The desktop and Safari form checks can run from a trusted private LAN with no hosted staging. From the repository, create a disposable app directory with `mktemp -d`, extract `git archive HEAD` into it and link its `node_modules` to the matching local installation or run a clean install there. Start from that copy using a clean process environment with synthetic access codes, a synthetic session secret, `APP_LOCATION=IL`, `ALLOW_LOCAL_SQLITE=true`, and an unused `PORT`. Use the Mac’s private Wi-Fi address and port from Safari on the same network. Keep the port private and stop the process after the session. The copy must contain no production env file or credentials. For example, from inside the disposable copy with Node on PATH:

```sh
env -i PATH="$PATH" APP_LOCATION=IL ALLOW_LOCAL_SQLITE=true PORT=38776 \
  ACCESS_CODE=synthetic-worker ADMIN_ACCESS_CODE=synthetic-owner \
  ACCESS_SESSION_SECRET=synthetic-lan-acceptance-only node server.js
```

Plain LAN HTTP can exercise the forms. iPhone service-worker and installed-app update acceptance requires a trusted HTTPS origin. None of these device or physical printer checks were performed in Stage 6B.

## Changed files and reproducibility

- `tests/browser/application-shell.cjs` exports synthetic fixture helpers and supports restarting the same disposable store.
- `tests/browser/integrated-operations.cjs` exports its HTTP and database test helpers and accepts PDF bodies.
- `tests/browser/stage6b-operations.cjs` covers matching and duplicate parity, workbook confirmation and history, browser inventory and delivery, and print/CSV artifacts.
- `tests/browser/stage6b-volume.cjs` seeds and measures baseline and candidate datasets and exercises 12-user concurrency and publication recovery.
- `docs/redesign-stage-6b-verification.md` records the result. PDF previews and test data remain outside Git. The Desktop copy includes a sibling artifact directory named manufacturing-tracker-stage-6B-artifacts with the outputs listed above and the baseline calendar PDF.

Set `STAGE6_BASELINE_DIR` to a disposable archive of the approved baseline with its identical dependencies available locally, `PLAYWRIGHT_MODULE` to local Playwright, and `CHROME_BIN` to local Chromium. Run the scripts directly using Node 24.14.1. Set `STAGE6B_ARTIFACTS` to a local output directory. The verification scripts deliberately use fresh synthetic database destinations.
