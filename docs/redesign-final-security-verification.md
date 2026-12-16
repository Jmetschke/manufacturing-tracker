# Manufacturing Tracker final security verification

December 16, 2026, Central Time. Received the complete brief through its closing marker. The clean starting branch was `bulk-inventory-locations`, at the Stage 6B documentation commit `1f684dfbdcf5d955418c868527729ce6221b29f1`. Its only change from the tested Stage 6B checkpoint `47ac3e298fce8b5e6fd7c60be2d281f3aade9af4` was the Stage 6B report.

**Verified release candidate and owner preview build** `e60d641fd371a33e455baf968c15dff0d834ad06`. The sole application-tree change is the three-line `package-lock.json` entry for `semver@7.8.6`, replacing 7.7.4 with the reviewed version, registry URL and SHA-512 integrity. The lockfile SHA-256 is `27b4cef317bcbd0dc5a2f4563aac77326ba55562be674dd12e5b382a4c49d919`. The manifest, overrides, native SQLite and application code are identical to Stage 6B. The subsequent documentation commit includes this report and the owner walkthrough.

**Release remains on hold for owner acceptance and a current risk decision.** Both production services, production environment settings and databases were outside this work. The preview uses entirely separate synthetic files and a non-production environment.

## Verification

| Check | Result |
| --- | --- |
| Complete automated suite on macOS ARM64, Node 24.14.1 | 165/165 passed with the corrected clean install |
| Complete automated suite in disposable Debian 12 linux/amd64, Node 24.14.1 | 165/165 passed |
| Independent calculation fixtures | 16/16 passed |
| Shooters pH and Quantity baseline equivalence | 2/2 passed, including reset, units and invalid-input scenarios |
| Chromium shell | Passed in Illinois primary, New York legacy split and New York legacy single-store using synthetic data |
| Linux clean install | `npm ci` with lifecycle scripts passed, including the native SQLite load |
| Linux Render-equivalent build and startup | Fresh `npm install` and `npm start` passed with a disposable database. The before/after lockfile checksum matched. Native SQLite 3.44.2 answered a query. |
| `npm audit` and `npm audit --omit=dev` | Both report 10 findings, with 2 low, 4 moderate, 3 high and 1 critical. The semver advisory is absent. |
| Owner preview | Separate Illinois primary configuration with file-backed primary and shared-calendar stores. The local app and same-network listener reported the verified SHA. |

The calculator tests used the approved pre-redesign source as read-only comparison input. The clean Linux runs used the repository archive and the corrected lockfile, without host node_modules. The three browser modes exercise deployment selection and runtime behavior locally. Physical-device, deployed-service and hosted database behavior remain owner or release-window checks.

## Remaining security findings

- The approved semver update resolves GHSA-rfgr-cjwv-66j6. Existing build and Twilio/jsonwebtoken parents accept 7.8.6. The JWT library’s runtime version tests use fixed range strings. The access-cookie, PDF and workbook paths do not provide untrusted semver ranges. [Semver advisory](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)
- The remaining critical package entry is `tar@6.2.1` in the native SQLite installation and download chain. sqlite3 depends on it directly and through node-gyp and cacache. The set includes archive overwrite, symlink/path handling and resource-exhaustion advisories. The highest first fixed version in the current inventory is 8.0.2. The installed parents declare tar 6.x ranges. Do not force this major under those parents. The application’s PDF and workbook routes use their own formats and do not hand uploaded data to node-tar. Trusted package and binary sources remain important because the native build can handle archives during installation. [Archive overwrite advisory](https://github.com/advisories/GHSA-34x7-hfp2-rc4v) · [Archive resource exhaustion advisory](https://github.com/advisories/GHSA-7c32-79xj-j3jp)
- `glob@7.2.3` and `@tootallnate/once@1.1.2` remain direct moderate and low findings in native build tooling. Their reviewed fixed versions are glob 14.0.6 and once 2.0.1. No relevant public app input path was identified. A compatible native-toolchain revision should clear these without substituting untested major versions. [Glob advisory](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) · [Proxy dependency advisory](https://github.com/advisories/GHSA-vpq2-c234-7xj6)
- The seven other audit entries are dependent-package findings. They are `sqlite3@5.1.7`, `node-gyp@8.4.1`, and `cacache@15.3.0` at high severity; `@npmcli/move-file@1.1.2`, `make-fetch-happen@9.1.0`, and `rimraf@3.0.2` at moderate severity; and `http-proxy-agent@4.0.1` at low severity. npm proposes installing SQLite 6.0.1 for most of this chain. That suggestion does not establish that every tar advisory clears or that the local SQLite fallback and backup tool remain compatible. Preserve the reviewed lockfile, use trusted registries and native binary sources, and keep operational credentials outside the build environment. Broader dependency changes require separate approval.

### Comparison with retained audit evidence

The current 25 tar advisory IDs exactly match Stage 6B and the retained full and production-only audit JSON from the earlier HTTP/workbook remediation, before the Nodemailer update. An audit snapshot tied specifically to the subsequently approved production commit `5e8c8d80fcabee8f905c8f538f6a96d58f1cdd3c` was unavailable. Its release notes record 10 package findings and the critical tar chain, but cannot independently prove the exact per-advisory inventory at that SHA. No new tar advisory ID or new reachable application exposure was identified in the artifacts available for comparison. The advisory set remains material because it includes critical archive overwrite and newer high availability findings. Prior risk acceptance does not carry forward automatically.

Current tar IDs from both npm audit outputs:

```text
GHSA-23hp-3jrh-7fpw  GHSA-343g-5v7x-x325  GHSA-34x7-hfp2-rc4v
GHSA-5qxq-cgm8-6j7r  GHSA-7c32-79xj-j3jp  GHSA-83g3-92jg-28cx
GHSA-8qq5-rm4j-mr97  GHSA-8x88-c5mf-7j5w  GHSA-9239-v992-p74f
GHSA-9hmx-4f52-v64x  GHSA-9ppj-qmqm-q256  GHSA-ffhw-4r4q-5cwv
GHSA-gvrf-jx37-rjv5  GHSA-gvwx-54wh-qm9j  GHSA-hqgx-p3r3-2cfg
GHSA-mhqm-9wj8-w7r4  GHSA-mpg7-vg3p-wc3m  GHSA-qffp-2rhf-9h96
GHSA-qv2w-fc3h-pm27  GHSA-r292-9mhp-454m  GHSA-r6q2-hw4h-h46w
GHSA-vmf3-w455-68vh  GHSA-w8wr-v893-vjvp  GHSA-wpwg-r92p-fjjh
GHSA-xm6h-2993-3ch9
```

## Owner preview and acceptance gate

See [the owner acceptance guide](redesign-owner-acceptance-guide.md) for the two local portals, synthetic codes, dated sample workflows and reset instructions. The app binds to loopback, with a separate Wi-Fi bridge bound to the Mac's private address and restricted to clients on that same subnet. The network endpoint was checked from the Mac. iPhone Safari, installed-app updates, physical printers and production deployment compatibility remain unverified. Production remains on hold until the owner has evaluated the preview and explicitly decided how to handle the current installation-chain risks.

After restoring the original synthetic snapshot, Chromium passed administrator overview and employee access checks. The publisher reported no pending dates. The stores contained six cooks across five dates, one published profile, five forecasts, 23 detailed timings, four labor sessions, five work reviews, two checklist observations, six availability records, two downstream allocations, three order and receipt lines, 11 storage locations, two bulk instances, three package records and three delivery cards. The administrator overview reported two active sessions and one pending correction. The employee view could read packages and inventory and was refused the administrator overview endpoint.
