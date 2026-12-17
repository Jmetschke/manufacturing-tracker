# Manufacturing Tracker Stage 7G owner acceptance guide

The existing employee walkthrough stays at http://127.0.0.1:38777/ on its original build. The new candidate is prepared separately and remains inactive. Finish the existing walkthrough and approve activation before using the commands below. Both previews use synthetic records.

## After approval

Start and seed the candidate once on the Mac. These commands use a separate port, application directory, and databases. The seed uses the Central operating date when first run.

```sh
cd /private/tmp/manufacturing-tracker-stage7g.rnKLZr
./acceptance/control start
PLAYWRIGHT_MODULE=/private/tmp/mt-calendar-architecture/browser/node_modules/playwright-core /private/tmp/mt-security-runtime/node-v24.14.1-darwin-arm64/bin/node acceptance/seed.cjs
./acceptance/control snapshot
./acceptance/control status
```

The status command should report build `f65474fe4c19128ab48f2ad5315fc6951869c041`. On the Mac open http://127.0.0.1:38778/admin.html for administration and http://127.0.0.1:38778/ for the employee portal. The synthetic codes are `DemoOwner472` and `DemoCrew839` respectively. Use separate private windows or browser profiles. For Safari on a phone joined to the same trusted Wi-Fi, use the address shown in the new directory's `acceptance/lan.log`. The local HTTP preview supports Safari walkthroughs. Installed-app upgrade and service-worker acceptance require a trusted HTTPS origin.

## Walkthrough

1. **Labor Review.** Open Jamie Reed’s pending overlapping correction and the earlier corrected record. Check the conflicting session and original notes. Preview a correction in Central Time, verify elapsed time less saved pauses, then save a reason and inspect the audit history.
2. **Daily Labor Roster.** Open today in Capacity & Forecasts. Avery is absent, Morgan drives all day, Robin drives half a shift, Jamie drives 2.25 hours and Casey works. A fresh seed should show about 13.08 dated hours needed, 11.75 available, and a 1.33-hour shortage. Switch a driver to Working and compare the employee overview with admin capacity. Try a future date and an invalid custom duration.
3. **Received Items & Storage.** Search for `citrus syrup`. Compare manual bottles in Training Ingredient Room with the received packages moved to Training Packaging Shelf. Use View in Location, then try supplier and no-match searches. Repeat on a narrow screen.
4. **Production Performance.** Try Today and Last 30 days. Review both completed Orchard Spark examples, active 500- and 750-piece batches, and the batch-level original and latest forecasts. Look for confirmed progress, remaining labor, and pending review. The incomplete Cloudberry forecast illustrates missing forecast information.
5. **Production Data Readiness.** Compare Orchard Spark Chews with Cloudberry Sample Drops and a product without assigned tasks. Expand an issue, follow the link to its workspace, and try the advanced history date filters and CSV export.
6. **Production Checklist.** In Today's Production or Outstanding Production, open the 750-piece Orchard Spark batch and select an employee. Select Counting while Prepare Chew Mix is incomplete. Cancel once and verify no change, then confirm. A fresh seed also lets you try Mark All Complete. Check the same requirement state from the employee portal and look up the batch in Production Completion History. Verify that the distinct Metrc milestone remains a separate action. To test an administrative reversal, use Review Requirement Status and Dependencies in Outstanding Production and enter a reason.
7. **Responsive layout.** Resize Ordered Items and Receiving and Catalog & Task Rates with the navigation expanded. Try a long value, a populated form, workbook upload controls, and modal access. Repeat key steps on the phone and check a physical print separately.

Use `./acceptance/control reset` in the new directory to restore the starting snapshot. It retains the previous synthetic state in a timestamped directory. Restart with `./acceptance/control restart` to keep edits. Sample invoices and workbooks are generated under the candidate's `acceptance/samples`. Production release remains on hold pending review.
