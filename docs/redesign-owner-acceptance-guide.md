# Manufacturing Tracker owner acceptance guide

The preview runs the Illinois redesign at verified build `e60d641fd371a33e455baf968c15dff0d834ad06`. All products, workers, invoices, packages and assignments below are fictional. You can edit, receive, move, start and finish records in the preview. Your changes persist here until you reset the synthetic data.

| Access | URL | Synthetic code |
| --- | --- | --- |
| Mac administrator | http://127.0.0.1:38776/admin.html | `DemoOwner472` |
| Mac employee | http://127.0.0.1:38776/ | `DemoCrew839` |
| iPhone Safari, employee | http://192.168.1.46:38776/ | `DemoCrew839` |
| iPhone Safari, administrator | http://192.168.1.46:38776/admin.html | `DemoOwner472` |

On the Mac, use a separate Safari profile, private window or browser for the employee portal if you are signed in to the admin portal. This keeps the role check separate. Keep the iPhone and Mac on the same trusted Wi-Fi. These addresses start with `http://`. If the Mac's Wi-Fi address changes, restart the preview and check the last line of its `acceptance/lan.log` for the current address. Plain private-network HTTP can exercise the Safari screens and forms. Service-worker and installed iPhone app update testing requires a trusted HTTPS origin. No installed-app upgrade or physical iPhone check has been performed.

## Try the seeded work

The seed date is **December 16, 2026** in Central Time. If you review the preview later, navigate the calendar and reports to the seed date and the adjacent days. Running sessions were seeded for UI evaluation and may show longer elapsed time if left open.

1. **Administrative navigation and location.** Sign in with the owner code. Look for the blue Illinois identity. Open and collapse the navigation, then go back and forward between sections. Bookmarks and the Operations Overview shortcuts should take you to the expected workspace.
2. **Operations Overview.** On the seed date, find two Orchard Spark Chews cooks under Today's Production. Compare Active Production with Labor → Batch Sessions. Morgan Vale starts running on the 500-piece batch and Robin Lark starts paused on the 750-piece batch.
3. **Production Calendar.** Open December 16 and compare the two batches of the same product. December 17 has a 600-piece Orchard Spark cook. December 18 has a 400-piece Cloudberry Sample Drops cook. Try moving a future cook within the preview and check the confirmation and retained batch details.
4. **Production Requirements.** Find Orchard Spark Chews. The published training profile includes Prepare Chew Mix and Counting (5's). Check the separate task basis, counting conversion and approved rate. An ordinary review should clearly show the published version and the forecast inputs.
5. **Labor forecasts and capacity.** Open Capacity & Forecasts and Employee Availability. Compare the five-person work schedule with the December 17 absence for Robin Lark. Open the saved 500-piece forecast and verify that allocated hours on a specific date are shown separately from the full batch forecast.
6. **Outstanding Production.** Find the December 12 Orchard Spark batch of 350 pieces. It has a confirmed preparation milestone and an approximate 50% counting update. Inspect its downstream packaging allocation on December 16. The batch should still show unfinished requirements.
7. **Employee Production Tracking.** Sign in with the worker code. Use Avery Finch or Casey Moss to start a new activity, and choose the exact 500- or 750-piece batch. Pause, refresh, resume and finish. Active status should also appear outside Production Tracking. Try Robin to inspect a session already paused.
8. **Manual checklist confirmation.** Open the 500-piece Orchard Spark checklist. Preparation is already checked. Confirm the remaining packaging step only when you intend to change the synthetic record. Check that confirmed progress changes after your action, while time spent is tracked separately.
9. **Optional Detailed Task Timer.** Find it under Tools. Choose an employee, Orchard Spark Chews, and Counting (5's). Time a brief synthetic activity, enter a quantity and save. It should appear in Detailed Timing History. The separate detailed timer should leave the batch session's recorded person-hours unchanged.
10. **Labor history and review.** On the admin portal, open Batch Sessions and review Jamie Reed's completed work. In Review, look for an overlapping time correction and the detailed timing entry with a very low quantity. Switch to Detailed Timing History and filter by the seed date and Orchard Spark Chews. Review entries and ordinary history should be easy to tell apart.
11. **Invoice upload and intake.** The Ordered Items list includes a seeded training invoice and a Paper Kite Supply pouch order. Use the two sample PDFs below to try multiple upload, then check quantity-per-package and the delivery list. Use Inventory intake to enter a second fictional receipt and select Training Ingredient Room.
12. **Received Items & Storage.** Find the fictional citrus syrup receipt in Training Ingredient Room. It was received as three packages of six. Try a location or quantity change and check the original receipt and the room balance. Training Packaging Shelf also has carton sleeves.
13. **Bulk Inventory Locations.** Search for fictional citric concentrate. Training Rack A has 24 units and a sealed-reserve note. Training Rack B has eight and an open-stock note. Try a note edit or move one instance. The other card and its note should remain independent. Open movement history to see the change.
14. **Current Packages.** Check the Orchard Spark 600-each parent and the Cloudberry 340-each parent. The split child is available for admin history but excluded from the employee pick list. Preview the update workbook, then confirm to change the Orchard parent to 575. Check the previous quantity remains available in history.
15. **Delivery Assignments.** Use Previous and Next around December 16. Skyler Wren has two stops that day, and Rowan Hart has adjacent-day assignments. On iPhone try the horizontal swipe between days. Edit a synthetic stop and refresh to check persistence.
16. **Shooters pH Calculator.** Enter 100 g for the high batch and 2% for the solution addition. The high-batch addition should display 2 g. Reset Defaults and confirm that the entered percentage clears to the configured default.
17. **Quantity Calculator.** Choose Mold (10g 1pk) and enter two. The total should be 80. Clear the calculator and confirm a zero total.
18. **Mobile navigation.** On iPhone Safari, try opening and dismissing the menu, reaching the courier and inventory forms, and using the keyboard while editing. If an active session exists, the location switch should warn you before leaving. Stop at the warning to keep this acceptance session local.
19. **Print and export.** Try Calendar Print View, room inventory print, Current Packages print and Detailed Timing History's CSV export. Check that quantities and dates agree with the screen. Calendar prints can include editing controls and narrow weekend columns, which were also present in the pre-redesign baseline. Today's Production uses ordinary browser print.

## Samples and preview controls

The existing six Stage 6B print/CSV samples and its baseline calendar comparison are in the Desktop folder `manufacturing-tracker-stage-6B-artifacts`.

- Upload inputs are in `/private/tmp/manufacturing-tracker-owner.TZXJHy/acceptance/samples`. Use `training-invoice-71.pdf`, `training-invoice-72.pdf`, and `fictional-current-packages-update.xlsx`. The current workbook is also included for reimport.
- **Stop:** `/private/tmp/manufacturing-tracker-owner.TZXJHy/acceptance/control stop`
- **Start:** `/private/tmp/manufacturing-tracker-owner.TZXJHy/acceptance/control start`
- **Restart with current synthetic data:** `/private/tmp/manufacturing-tracker-owner.TZXJHy/acceptance/control restart`
- **Reset to the original synthetic scenario:** `/private/tmp/manufacturing-tracker-owner.TZXJHy/acceptance/control reset`. This puts the prior synthetic state in a timestamped `before-reset` folder before launching from the initial snapshot.
- **Status:** `/private/tmp/manufacturing-tracker-owner.TZXJHy/acceptance/control status`

Run these commands in Terminal. The preview copy is disposable and lives under `/private/tmp`. It is separate from the Git checkout. macOS can remove temporary directories after a later restart or cleanup.

## When to hold release

Record ordinary usability feedback such as a confusing label, too many clicks, narrow columns, or a difficult touch target. Flag a potential release blocker if the wrong location or role is exposed, an essential action fails, a save disappears or creates a duplicate, quantities or labor totals differ from the source records, progress changes without your confirmation, or a print/export omits an operationally necessary record. Include the portal, date, record name and steps. Do not use production records for the walkthrough. Production release remains on hold until you have given feedback and explicitly reviewed the current residual dependency risks.
