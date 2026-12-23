# Illinois Dropbox delivery synchronization

The local authorization CLI uses an offline OAuth authorization code and requests only `files.metadata.read` and `files.content.read`. No redirect URI is required. The OAuth client key, app secret and refresh token are stored privately outside the repository by the CLI.

## Render configuration (Illinois only)

| Key | Value |
|---|---|
| DROPBOX_DELIVERY_SYNC_ENABLED | true |
| DROPBOX_APP_KEY | EO Main App key, entered privately |
| DROPBOX_APP_SECRET | EO Main App secret, entered privately |
| DROPBOX_REFRESH_TOKEN | Offline refresh token from the local authorization |
| DROPBOX_DELIVERY_FILE_ID | id:T2EOL9miqwIAAAAAAAAXmw |
| DROPBOX_DELIVERY_TEAM_NAMESPACE | 2224543907 |
| DROPBOX_DELIVERY_POLL_SECONDS | 300 (optional, 30–86400) |
| DROPBOX_DELIVERY_SETTLE_SECONDS | 30 (optional, 5–60) |

Keep existing APP_LOCATION=IL, deployment binding, Turso configuration and calendar authority. Leave exchange disabled. New York needs none of these Dropbox keys and has no scheduler or Dropbox UI. The explicit environment gate must be enabled before an administrator can use sync controls. A database-backed pause persists across restarts.

The three credentials must be entered directly in Render's private environment settings only during an authorized deployment. Never include them in Git, screenshots or logs.

## Behavior

The first enabled check downloads the current revision after two matching metadata reads separated by the settling interval. A successful import and revision marker commit in the same primary database transaction. A persistent expiring lease prevents simultaneous checks across instances. Failed parsing preserves the schedule; automatic checks skip the rejected revision until it changes (Sync Now can retry). Provider failures are retried at subsequent checks. The existing delivery import and its alerts are shared by manual and automatic uploads. A successful manual upload or card edit preserves the currently observed Dropbox revision and waits for a new revision. If no revision has been observed, the next check establishes a manual-protection baseline. Existing older deliveries are retained by the original parser/import rules.

The new initialization is additive and Illinois-only. During deployment, keep automatic sync disabled until the owner authorizes importing the current Dropbox revision. Start with a fresh verified production backup. Review the first imported schedule and warning counts before enabling ongoing polling.
