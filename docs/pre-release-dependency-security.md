# Pre-release dependency security review

This change is based on the retained primary-authority checkpoint `9b3eb1ffb97de384c994262cafe912f516686017`. No production credentials, live database, Render setting, or remote branch was used or changed during remediation.

## Audit results

| Audit | Before | After |
| --- | --- | --- |
| `npm audit` | 21 entries with 2 low, 6 moderate, 11 high, and 2 critical | 11 entries with 2 low, 4 moderate, 4 high, and 1 critical |
| `npm audit --omit=dev` | 21 entries with the same severity counts | 11 entries with the same severity counts |

npm reports both affected packages and dependency parents. The clean installed tree and both updated audits cleared the requested runtime findings. Targeted overrides keep the existing Express, Twilio, workbook and LibSQL parent packages. The query parser override deliberately takes a newer compatible 6.x implementation across both Express and body-parser, which no longer resolve separate vulnerable copies.

| Resolved package | Before | After |
| --- | --- | --- |
| `body-parser` | 1.20.5 | 1.20.9 |
| `qs` | 6.14.2 and 6.15.1 | 6.17.2, deduplicated |
| `proxy-addr` | 2.0.7 | 2.0.8 |
| `@xmldom/xmldom` | 0.8.13 | 0.8.15 |
| `fflate` | 0.7.4 | 0.7.5 |
| `ws` | 8.20.0 | 8.23.2 |
| `axios` | 1.18.1 | 1.22.0 |
| `follow-redirects` | 1.16.0 | 1.16.3 |
| `brace-expansion` | 1.1.14 | 1.1.21 |
| `ip-address` | 10.2.0 | 10.7.7 |

Axios also moved `form-data` to 4.0.6 and removed its `proxy-from-env` dependency. If production SMS uses a managed proxy, validate that environment explicitly before first operational use.

## Residual exposure

- **SMTP runtime.** `nodemailer@9.0.3` remains high. The app sends text alerts through a configured SMTP transport to admin-managed recipients. Retain the trusted-transport requirement and review a patched major upgrade separately. The registry published 10.6.7 during this review. Re-audit the selected version and validate SMTP TLS/authentication, address handling and alert delivery in a non-production fixture before adopting it.
- **Native SQLite installation chain.** Remaining entries are `tar` (critical), `cacache`, `node-gyp`, `sqlite3` (high), `@npmcli/move-file`, `glob`, `make-fetch-happen`, `rimraf` (moderate), and `@tootallnate/once` and `http-proxy-agent` (low). Production requires Turso and loads the native SQLite driver only for the explicitly enabled local fallback. The production install can still execute native package lifecycle scripts. User upload handlers do not pass files to this tar chain. npm suggests SQLite 6.0.1, but its manifest still declares tar 7.x and advisories extend below 8.0.2. Do not assume that upgrade clears the tree or force tar 8 under older tooling. A separately approved production-only package boundary could move the fallback to a development dependency or dedicated local installation workflow. Local tests which exercise the fallback and backup script would still need it. Do not omit every optional dependency, since LibSQL and PDF dependencies use platform-specific optional packages. This separation was evaluated and requires further approval.

## Verification and release gate

- Verified the official Node **24.14.1** macOS ARM64 archive checksum, then ran a clean `npm ci` with scripts enabled. The native SQLite module loaded and completed an in-memory query.
- All **154** automated tests passed, including the existing 150 and 16 independent calculation fixtures. Added checks cover valid compressed JSON, URL-encoded forms, nested query parsing, body limits, raw PDF transport, workbook parsing and rejection, a mocked libSQL WebSocket query/reconnect, and mock mail and SMS transports.
- Local desktop and emulated iPhone acceptance and the integrated manufacturing workflow passed. Separate disposable databases exercised authority preview/apply, replay protection, application startup, allocation transactions, cook movement, and publication. Pending dates survived a restart while shared publishing was unavailable. After recovery, the queued move published once and a cancellation removed the batch.
- Isolated HTTP smoke tests accepted two supplier PDF uploads, item-master and inventory workbook previews, and delivery workbook import. Three malformed workbook submissions were rejected. No notification was delivered to an outside recipient.
- **Before deployment, run a clean Linux build with scripts enabled under Node 24.14.1** and verify start, native dependencies and audited resolutions. This review used macOS. Hosted Turso behavior and physical-phone acceptance remain separate release checks.

The runtime blockers identified for HTTP and workbook parsing are resolved in the tested lockfile. Keep automatic deployment disabled until the release gates pass. Suspend all database writer processes before final backups and apply. HTTP maintenance mode alone leaves startup and background writes possible. Retain the coordinated cutover in the [release runbook](production-labor-release-plan.md#primary-authority-release-sequence).
