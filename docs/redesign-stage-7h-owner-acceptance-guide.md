# Manufacturing Tracker Stage 7H owner acceptance guide

The original preview on port 38777 and inactive Stage 7G candidate on port 38778 are preserved. Two independent Stage 7H preparations are ready. Both use build `74564c52e0d58de81b561f976ff270ae99e58ba2` and have separate synthetic SQLite databases and reset snapshots.

## Activate only after approval

Use the preserved-record candidate if you want to continue with a copy of your earlier owner walkthrough.

```sh
cd /private/tmp/manufacturing-tracker-stage7h.PVgW4s
./acceptance/control start
./acceptance/control status
```

Use the reference walkthrough for deliberately prepared exception and scheduling examples. Its starting fixture operating date is Friday, December 18, 2026, Central Time.

```sh
cd /private/tmp/manufacturing-tracker-stage7h-reference.YhjV6R
./acceptance/control start
./acceptance/control status
```

| Preview | Administrator URL | Employee URL |
| --- | --- | --- |
| Preserved-record | http://127.0.0.1:38780/admin.html | http://127.0.0.1:38780/ |
| Reference walkthrough | http://127.0.0.1:38781/admin.html | http://127.0.0.1:38781/ |

Use synthetic access codes `DemoOwner472` for administration and `DemoCrew839` for employees. Use separate private windows or browser profiles. For iPhone Safari, join the same trusted Wi-Fi as the Mac and see the corresponding preview's `acceptance/lan.log` for its current same-network address. The LAN address can change. The local preview supports a plain-HTTP walkthrough. Full installed-app upgrade and service-worker acceptance requires a trusted HTTPS origin.

The reference data was seeded in a separate disposable instance, verified, and copied into the inactive reference preview. Dates are fixed to its December 18 fixture. If the walkthrough occurs on a later day, use the calendar and advanced cook-date filters to inspect those saved records, or request a fresh synthetic seed for the new operating date.

## 1. Plan — Production Calendar

1. Open Production Calendar and inspect December 18. Three compact Orchard Spark Chews batches appear on the same day. Inspect the 500-, 750- and 275-piece cards. Open a card to see the underlying batch details and Edit Batch operation.
2. Turn Daily labor capacity on and off. The fresh reference scenario has approximately 13.08 dated hours needed and 11.75 available, a 1.33-hour shortage. Compare with Capacity & Forecasts and the Daily Labor Roster. Morgan is driving all day, Robin half day, Jamie has 2.25 driving hours, Avery is absent and Casey is working. Change one status and refresh the calendar to verify the capacity update.
3. Open Production Needs. Upload a suitable synthetic sample or use the existing report state. Close the dialog and verify the calendar keeps the selected date range.
4. Find the future 600- or 550-piece Orchard Spark batch. It appears as a compact batch with its forecast retained. Use Move Cook or drag to a valid destination. Review the downstream allocation choices and cancel once. Move only after review and verify the batch identity and current cook date. Use Today, Previous and Next to navigate.
5. Open Add Batch and an empty date. Verify the intended date is populated and that the original editor and save behavior still work.
6. Find the active 350-piece batch's Counting allocation, including its earlier assigned date. Use Move Task to propose a later date. Review any existing progress and historical allocated hours, enter an appropriate synthetic override reason when required, preview the impact and save. The original cook date should remain the same. The old assignment remains visible in history.
7. Repeat with the narrow layout. Check the day list, long names, date controls, editor and Move Cook/Move Task without dragging. Print with the existing Print View and check the actual print separately.

## 2. Execute — Employee Today's Production

1. Open the employee portal and Today's Production on the reference fixture date. Check the high-, normal- and low-priority labels and the distinction between today, assigned-today work from an older cook, and carryover. Unstarted future cooks should be absent.
2. Select a synthetic employee in the checklist selector. Find the 750-piece Orchard Spark batch, select View Checklist, and inspect its next and pending requirements. Select the later requirement, inspect the preceding required tasks, cancel, and check that the counts remain unchanged. Repeat and explicitly confirm all listed tasks.
3. In the administrator portal, open the same batch's checklist and review confirmed progress and the saved employee audit. Verify checklist confirmation has not created recorded labor sessions.
4. Open Batch Details on an applicable working batch and save a synthetic Metrc number. Verify it persists. Change priority and check that the worklist refreshes. A reviewed administrative priority may control the effective ordering. Verify the separate final Metrc milestone remains independently accessible.
5. Inspect the compact kitchen tasks, processing, events and test pickup categories. Open any scheduled activities. Verify operational information remains reachable.
6. Resize on the Mac and repeat the checklist and metadata operations on the actual phone. Check readable controls, scrolling, and completion dialogs.

## 3. Intervene — Outstanding Production

The reference fixture has the following deliberately prepared examples before making changes.

| Batch | Expected primary grouping |
| --- | --- |
| Orchard Spark Chews, 350 pieces | Overdue dated Counting work |
| Orchard Spark Chews, 750 pieces | Behind expected labor-based progress |
| Orchard Spark Chews, 275 pieces | Outstanding work needing scheduling |
| Orchard Spark Chews, 420 pieces | On track, with upcoming work despite an old cook |
| Orchard Spark Chews, 500 pieces | Production requiring further information, including labor awaiting review |

1. Compare summary counts and the worklist. A batch can have several issues but appears only once. Review the known remaining labor and any incomplete-estimate warning.
2. Open the 350-piece batch's outstanding work dates and inspect the overdue age. Use the rescheduling action or its calendar task card to move the eligible outstanding work. Verify the currently overdue indicator changes while the original allocation remains in history.
3. Open the 750-piece batch and compare expected progress with confirmed labor-weighted progress. This is a labor-based exception. Check the independent scheduled dates. Use Manage Checklist and try the sequence confirmation and cancel controls.
4. Open the 275-piece batch and schedule a reviewed outstanding requirement. Verify it appears on its assigned calendar date.
5. Inspect the 420-piece batch. The old cook date alone should not create an overdue warning when its assigned work is upcoming.
6. Inspect incomplete information in the 500-piece batch. Follow the missing-information action, and review Labor Review, Data Readiness and Production Requirements. Include the future Cloudberry batch through Advanced Filters to inspect its insufficient forecast information. Do not fill unknown information with fictional values merely to remove a warning.
7. Search by product or batch, change exception and priority, open Advanced Filters, try future or historical scope, then Reset Filters. Verify empty states and pagination where applicable.

The Stage 7G analytics, checklist history, storage search, availability and labor review workflows remain available. Verify the corresponding workflows if you make changes to a batch or employee.

## Reset and restart a synthetic candidate

From that candidate's directory, use `./acceptance/control restart` to retain edits. Use `./acceptance/control reset` to restore its own verified starting state. Reset retains edited data in a separate timestamped folder. Each preview has its own sample invoices and workbooks under `acceptance/samples`. Neither operation should affect ports 38777 or 38778.

Flag missing records, unexpected completion, incorrect labor or deadline classifications, failed saves and location or permissions issues before accepting the release. Physical iPhone, installed-app upgrades, physical printer acceptance and review of the remaining dependency risks are still pending. Production release remains on hold.
