# Manufacturing Tracker Stage 7 owner acceptance guide

The Stage 7 Illinois preview is at build `6e99748e4099066f84d229696f28749c3bdffdcc`. The fixture operating date is Thursday, December 17, 2026, Central Time. Use this date in the administrator's dated views. The employee Daily Labor Overview always follows the current operating date.

| Access | URL | Synthetic access code |
| --- | --- | --- |
| Mac administrator | http://127.0.0.1:38777/admin.html | `DemoOwner472` |
| Mac employee | http://127.0.0.1:38777/ | `DemoCrew839` |
| iPhone Safari employee | http://192.168.1.46:38777/ | `DemoCrew839` |
| iPhone Safari administrator | http://192.168.1.46:38777/admin.html | `DemoOwner472` |

Use a separate private window or browser for employee and administrator sessions. Keep the Mac and iPhone on the same trusted Wi-Fi. The LAN address was verified from the Mac. Plain HTTP supports Safari walkthroughs. Installed-app update and service-worker checks need a trusted HTTPS origin. Physical devices and physical printers were outside the automated verification.

## Six corrections to try

1. **Employee Availability.** Open Avery Finch’s weekly schedule. The normal 8:00 AM–4:30 PM shift has a 30-minute break. December 17 has an absence that deducts 8 hours. Casey Moss is scheduled for a two-hour shift and Morgan Vale has a scheduled day off. Robin Lark has a future absence for December 19–21. In Employee absence, clear Avery’s checkbox and save the reviewed preview. The daily pool should rise from 2 to 10 hours. Reapply the absence or use reset before checking the shortage. To exercise overnight work, enter 10:00 PM–6:00 AM and verify the next-day option. Use exact timed breaks if the deduction across dates needs to be known.
2. **Production Requirements.** Search Orchard Spark Chews. Preparation and Counting (5's) are assigned. Counting has a weighted historical average and a separately approved rate. Cloudberry Sample Drops has a task with no exact historical data. Add, remove or reorder a task and save without supplying a rate. Check that older batches with a saved forecast keep their previous requirement order. Advanced Settings retains the full rate and conversion workflow.
3. **Production Checklist.** In the employee portal select Casey Moss and the 750-piece Orchard Spark Chews batch. Open Production Checklist. Prepare Chew Mix should be Ready and Counting should be Pending. Select the Counting confirmation, check that the dialog names Prepare Chew Mix, and cancel once. Both should stay incomplete. Open it again and choose Confirm All as Complete. Both should display Completed, and the 500-piece batch should retain its own progress. Check that recorded labor is independent of the confirmation. The 500-piece batch already has its preparation step confirmed.
4. **Ordered Items and Receiving.** Open the section from both portals and the Operations Overview shortcut. Its heading should use the new name. Try the earlier Ordered Items bookmark, followed by the sample invoice upload and inventory intake to Training Ingredient Room. Existing receiving, correction and quantity behavior should be familiar.
5. **Tools.** On the Illinois employee portal check the desktop navigation and mobile drawer for a flat Tools heading containing pH Calculator. The Detailed Task Timer and Quantity Calculator do not appear in the ordinary navigation. The production tracking screen also omits the Detailed Task Timer shortcut. Open pH Calculator, enter 100 g high-batch size and 2% solution addition, and check 2 g. Reset Defaults. Administrative detailed timing history remains under Labor.
6. **Daily Labor Overview.** Before editing the scenario, compare the employee page with the December 17 Capacity & Forecasts day. Both should show approximately 3.58 dated man-hours needed and 2.00 available. The employee page shows 10.50 scheduled shift hours, 0.50 break hours, and an 8-hour absence. The shortage is about 1.58 hours. Look for the December 13 Orchard Spark batch in today's workload. After step 3, refresh the employee page to see the 750-piece batch's confirmed progress. Moving the future Cloudberry cook to today introduces an incomplete forecast. The completion and remaining-work fields remain distinct from finalized labor time.

The sample PDFs and workbook are under `/private/tmp/manufacturing-tracker-stage7.vyvyJc/acceptance/samples`. Original Stage 6B print samples remain in `~/Desktop/manufacturing-tracker-stage-6B-artifacts`.

## Manage the disposable preview

Run these commands from Terminal. The earlier preview on port 38776 is separate and retains its synthetic data.

```sh
/private/tmp/manufacturing-tracker-stage7.vyvyJc/acceptance/control status
/private/tmp/manufacturing-tracker-stage7.vyvyJc/acceptance/control restart
/private/tmp/manufacturing-tracker-stage7.vyvyJc/acceptance/control stop
/private/tmp/manufacturing-tracker-stage7.vyvyJc/acceptance/control start
/private/tmp/manufacturing-tracker-stage7.vyvyJc/acceptance/control reset
```

Restart keeps Stage 7 edits. Reset saves the edited synthetic state in a timestamped folder, then restores the seed. Copies of the earlier owner preview's two databases are in `acceptance/previous-owner-preview` under the new preview directory. The original earlier seed and its working data remain in their original folders. These are temporary local paths. If Wi-Fi changes, restart the new preview and check its `acceptance/lan.log` for the current address.

Flag failed saves, missing records, calculation discrepancies, permissions problems, or unexpected checklist completion as possible release blockers. Record usability issues such as confusing labels or touch targets separately. Production release still requires your approval.
