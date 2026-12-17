# Administrative checklist architecture assessment

Today's Production and the calendar still display the generic batch milestones stored
in the authoritative schedule day's JSON. Batch Checklist History also reads those
milestones across dates. Outstanding Production and employee Production Tracking
use the permanent batch UUID and stable requirement IDs from a saved forecast and
its published profile version. A generated calendar task UUID identifies a calendar
task. It does not establish a requirement relationship on its own.

The operational sources overlap when a particular requirement has an explicitly
reviewed checklist key. The shared completion operation writes the applicable
legacy milestones and an immutable sequence receipt under the same calendar
revision. The receipt preserves the requirement IDs and measurement scopes,
profile and snapshot, direct and preceding task selections, employee and timestamp.
Existing administrative reviews retain corrections and their reasons. Calendar
observations preserve evidence of changes to the legacy milestones.

Manufacturing progress, remaining labor and Production Performance already consume
the same confirmed requirement evidence. A percentage based on generic milestones
is a historical checklist count. It cannot substitute for labor-weighted progress.
Metrc final count is a distinct regulatory milestone. Unmapped milestones remain
available and no historical requirements are inferred from them.

Illinois primary and New York single-store commit receipts with the operational
calendar in the same SQLite transaction. New York legacy split commits to the
authoritative calendar, then retries delivery of the receipt to the labor store
using the existing outbox. Administrative and employee confirmations should use
the same completion operation in all three configurations.
