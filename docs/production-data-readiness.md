# Production Data Readiness

Open **Admin → Production Data Readiness**. The dashboard inventories product and task evidence and provides a filtered CSV. Expand the product and then a task to see the contributing sources and candidate rates. Use **Data source integrity** to inspect missing and orphaned IDs and to open the existing Entries and Entries for Review tabs.

## Source inventory

- The item master supplies item IDs, brand, alternate names, METRC names, and imported default batch quantity. The administrative calendar options and templates are shared with the dashboard. The dashboard also reads the server's existing calendar aliases, checklist rules, and product-family rate pools. It inspects saved generated tasks against permanent batch IDs or reviewable legacy relationships. A template backed entirely by item-task assignments is labeled as a fallback.
- Sources can disagree. A unique catalog-name match to the calendar label or an existing calendar alias is shown as an existing mapping. Alternate-name-only matches, duplicate names, conflicting links, completion aliases, missing task IDs, and discrepancies across sources are surfaced for review. Checklist controls without configured timing mappings are displayed separately from identified requirement candidates. A task listed in several checklist controls can represent one timing operation.
- The manufacturing view includes item-master entries with production evidence, such as a brand, assignments, or a calendar or checklist link. Unresolved calendar labels and unclassified item-master entries have separate categories. Swag and Delivery Order are separate nonproduction entries and excluded from manufacturing counts and pooled candidates.
- Phase grouping comes from existing checklist categories. Unclassified entries include tasks without a category or with conflicting categories. Calendar requirements and checklist rules are operational evidence. They do not establish an approved requirement set.

## Historical calculations

The history query returns one aggregate row per referenced item/task pair. A usable row has an end timestamp and positive, finite numeric duration and quantity. A flag, candidate test date, possible overlap, or unconfirmed quantity basis is not an exclusion rule. The work-date filter is inclusive. Undated or invalid-date rows are most reliably investigated with the date range cleared.

The candidate rate is `SUM(valid duration_seconds) / SUM(valid quantity)`, using floating-point sums. Recorded units per hour are `3600 × SUM(valid quantity) / SUM(valid duration_seconds)`. An unavailable rate is null. Exact candidates use the item and task IDs. Family candidates use configured pool membership for the same resolved task ID. Task-wide candidates aggregate eligible data for that task across known items outside the explicitly nonproduction catalog and may include the exact product. These diagnostic recomputations can differ from the calendar name-based pooling or the standalone estimator's currently published rate lookup. Imported references display their original provenance and counts and are not date-filtered. None of the candidate sources is selected or approved by this dashboard.

Production Tracking actuals show the full finalized person-hours of sessions started within the selected Central Time date range, plus counts of open, pending, and unlinked sessions. These hours are not a Task Timer rate input. Output basis and plan confirmation provenance reflect current unsuperseded output events and are independent of the date window. A previously confirmed output target basis does not establish the current calendar quantity basis or the basis of historical timing or downstream requirements.

## Review signals and limitations

- The existing Entries report's **before May 21, 2026** convention is displayed as potential test activity. Configured task thresholds and existing concern-review markers remain visible.
- A sample below three usable observations and observations older than 365 days are review cues only. Neither changes sample inclusion. Multiple flags can describe the same records.
- Overlap candidates compare recorded start and end timestamps within the selected window. Exact historical pause boundaries are unavailable. For legacy rows, the comparison uses a unique known employee identity or the recorded name. Ambiguous identities are flagged without being merged into an employee ID.
- Potential repeated shared quantities use linked rows for different employees with the same original batch, item, task, work date, and quantity. This heuristic cannot establish duplication, and it does not identify every repeated quantity across legacy or switched sessions.
- A grouped operation such as counting, bagging, filling, or packaging is a cue to confirm measurement basis. The dashboard performs no name-based conversions and cannot establish whether stored quantities use incompatible bases.
- Product paging limits browser payloads, and detail sections expand locally. A filtered request still calculates global coverage for the selected historical dates. SQLite groups timers and uses window functions for review signals. The server aggregates calendar JSON without sending raw calendar rows or timer rows to the browser. Full-history query latency and data coverage on live records remain unverified.
- Both data routes require the existing administrator access level. The export contains aggregate data and source provenance without employee-level rows. CSV values that could be interpreted as spreadsheet formulas are escaped. A query failure returns an error instead of an empty successful report.

## Administrator decisions before forecasting

Confirm complete requirements by product, settle ambiguous item and task mappings, establish scheduled, required, historical, and actual-output bases independently, and review historical samples and imported references. Approve the rate eligibility policy and any conversions in later phases. Missing estimates must remain explicit. Actual elapsed labor cannot prove production completion or establish a detailed task rate on its own.
