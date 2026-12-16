# Stage 1 application shell

## Local preview

Use a clean local copy without production environment files or credentials. Install the locked dependencies and start with Node.js 24.14.1.

```sh
APP_LOCATION=IL ACCESS_CODE=local-user ADMIN_ACCESS_CODE=local-admin PORT=3564 npm run start:local
```

Use `NY` to preview New York. Open `http://localhost:3564/` for the employee shell or `http://localhost:3564/admin.html#section=calendar` for admin. Local SQLite uses `data/database.sqlite` in that copy. Use a separate copy for a separate local database. With no local location, the shell displays Location unverified and does not offer the primary switch or installation.

The browser regression script accepts `PLAYWRIGHT_MODULE`, `CHROME_BIN`, and `STAGE1_ARTIFACTS` and creates disposable local databases for all three modes. Run `node tests/browser/application-shell.cjs`. Playwright and Chromium are test workstation tools rather than application dependencies.

## Production binding gate

For each service, obtain and review its own Render service ID, canonical Render origin, exact primary Turso hostname and exact shared Turso hostname (or confirmation of single-store topology). Obtain the expected destination values from the separately reviewed deployment inventory, not by copying blindly from currently configured connection variables. The server compares them with the actual URL hostnames before constructing any database client. The binding contains no credential. Example shape:

```json
{
  "location": "IL",
  "origin": "https://manufacturing-tracker.onrender.com",
  "serviceId": "srv-reviewedserviceid",
  "primaryHost": "approved-primary.example.com",
  "calendarHost": "approved-calendar.example.com"
}
```

Store that JSON as the service-specific `APP_DEPLOYMENT_BINDING` value. Set `APP_LOCATION` to `IL` or `NY`. Set `calendarHost` to JSON null for a legacy single-store deployment and leave both calendar connection settings unset. Legacy split mode uses a distinct calendar endpoint. Production rejects missing or contradictory bindings; the app does not take database URLs from APP_LOCATION. Render supplies `RENDER_SERVICE_ID` and `RENDER_EXTERNAL_URL`. Keep both Turso token pairs service-specific and verify database scope in an independently authorized preflight. The synthetic validation tests do not establish hosted token scope.

Keep automatic deployment disabled on both services. Verify each service's binding and credentials independently, save the new identity and binding settings without deploying, and verify the saved values against the inventory. Only then separately authorize and deploy the reviewed commit to one service at a time. Illinois keeps primary authority. New York keeps its existing authority configuration. Verify service-specific branding, login and calendar behavior before authorizing the second deploy. Missing New York binding information gates that service's rollout, not the local work. No calendar migration is needed to activate the shell in legacy mode.

The manifest keeps its existing start URL, scope and icons. Installed names and theme colors distinguish locations. Dedicated icon artwork and physical-device installation testing remain optional follow-up work.
