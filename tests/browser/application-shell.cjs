const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, mkdir } = require("node:fs/promises");
const { createServer } = require("node:net");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { targetKey } = require("../../server/shared-calendar");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const repo = path.resolve(__dirname, "../..");
const employeeCode = "synthetic-stage1-employee";
const adminCode = "synthetic-stage1-admin";

async function startFixture(directory, code, mode) {
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));

  const primary = path.join(directory, code + "-" + mode + "-primary.sqlite");
  const shared = path.join(directory, code + "-" + mode + "-shared.sqlite");
  if (mode === "primary") {
    const db = new DatabaseSync(primary);
    db.exec("CREATE TABLE shared_schedule_authority(id INTEGER PRIMARY KEY, target_key TEXT, authority_id TEXT)");
    db.prepare("INSERT INTO shared_schedule_authority VALUES (1, ?, ?)").run(targetKey("file:" + shared), "synthetic-stage1");
    db.close();
  }

  const seed = new DatabaseSync(mode === "split" ? shared : primary);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const date = Object.fromEntries(parts.map(({type, value}) => [type, value]));
  const today = [date.year, date.month, date.day].join("-");
  const batch = { item: "Sample Production Batch", units: "500" };
  if (mode === "primary") batch.batch_id = "1b8eff29-f331-4c80-8a41-8627c381ec87";
  const trackingBatch = { item: "Daytime Focus Micro Pump", units: "250" };
  if (mode === "primary") trackingBatch.batch_id = "64e690e0-64fc-4d51-9545-cda522edd7f8";
  seed.exec("CREATE TABLE schedule_days(schedule_date TEXT PRIMARY KEY, tasks TEXT, updated_at TEXT)");
  seed.prepare("INSERT INTO schedule_days VALUES (?, ?, ?)").run(today, JSON.stringify({ batchHijnx: [batch, trackingBatch] }), today);
  seed.close();

  const env = {
    PATH: process.env.PATH, PORT: String(port), APP_LOCATION: code,
    ACCESS_CODE: employeeCode, ADMIN_ACCESS_CODE: adminCode, ACCESS_SESSION_SECRET: "local-stage1-only",
    TURSO_DATABASE_URL: "file:" + primary, TURSO_DATABASE_TOKEN: "synthetic-stage1"
  };
  if (mode !== "single") {
    env.TURSO_CALENDAR_URL = "file:" + shared;
    env.TURSO_CALENDAR_TOKEN = "synthetic-stage1";
  }
  if (mode === "primary") env.CALENDAR_AUTHORITY = "primary";
  const child = spawn(process.execPath, ["server.js"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  const baseURL = "http://127.0.0.1:" + port;
  let log = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { log += chunk; });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(log);
    if (await fetch(baseURL + "/app-version").then(r => r.ok, () => false)) return { child, baseURL };
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error("Fixture startup timed out.\n" + log);
}

async function revealSection(page, key) {
  const button = page.locator('[data-section="' + key + '"]');
  const groups = await button.locator("xpath=ancestor::details/summary").all();
  for (const summary of groups) {
    if (!await summary.evaluate(element => element.parentElement.open)) await summary.click();
  }
  await button.click();
}

async function verify(browser, fixture, location, mode, artifacts) {
  const { baseURL } = fixture;
  const expected = "Manufacturing Tracker — " + (location === "IL" ? "Illinois" : "New York");
  const other = location === "IL" ? "new-york" : "illinois";
  const desktop = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 } });
  const page = await desktop.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const manifest = await (await desktop.request.get("/manifest.json")).json();
  assert.equal(manifest.name, expected);
  assert.equal(manifest.short_name, "Tracker " + location);
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  await page.goto("/admin.html#section=calendar");
  await page.waitForFunction(() => document.title.endsWith("| Sign in"));
  assert.equal(await page.locator("h1").textContent(), expected);
  await page.locator("#accessCode").fill(adminCode);
  await page.getByRole("button", { name: "Enter App" }).click();
  await page.locator('[data-section="calendar"][aria-current="page"]').waitFor();
  assert.equal(await page.title(), expected);
  assert.equal(await page.locator(".app-heading-brand strong").textContent(), expected);
  const status = await (await desktop.request.get("/admin/shared-schedule")).json();
  assert.deepEqual(status, mode === "primary" ? { stale: false, pendingDates: [] } : { enabled: false });
  const database = await (await desktop.request.get("/admin/database-status")).json();
  assert.equal(database.database.url, undefined);
  assert.equal(database.database.path, undefined);
  assert.equal(await page.locator("[data-section]").count(), 20);

  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.locator("#appNavigation").waitFor({ state: "hidden" });
  assert.equal(await page.locator(".app-heading-brand strong").textContent(), expected);
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByText("Connected Apps", { exact: true }).click();
  const opposite = location === "IL" ? "NY" : "IL";
  await page.locator(`[data-connected-region="${opposite}"]`).click();
  assert.equal(await page.locator(".app-heading-brand strong").textContent(), expected);
  assert.equal(await page.locator(`[data-connected-links="${opposite}"]`).isVisible(), true);
  await page.getByText("Connected Apps", { exact: true }).click();
  await revealSection(page, "deliveryAssignments");
  await page.goBack();
  await page.locator('[data-section="calendar"][aria-current="page"]').waitFor();
  await page.goForward();
  await page.locator('[data-section="deliveryAssignments"][aria-current="page"]').waitFor();
  await page.evaluate(() => showAdminTab("productionRequirements", { itemId: 1 }));
  await page.locator('[data-section="productionRequirements"][aria-current="page"]').waitFor();
  await revealSection(page, "entries");
  await page.reload();
  await page.locator('[data-section="entries"][aria-current="page"]').waitFor();
  assert.equal(await page.locator('.app-nav-subgroup').evaluate(el => el.open), true);
  await page.screenshot({ path: path.join(artifacts, location + "-labor.png") });
  const panels = {
    daily: "dailyPanel", calendar: "calendarPanel", outstandingProduction: "outstandingProductionPanel",
    productionLabor: "productionLaborPanel", review: "reviewPanel", entries: "entriesPanel",
    productionCapacity: "productionCapacityPanel", employeeAvailability: "employeeAvailabilityPanel",
    productionPerformance: "productionPerformancePanel", ordered: "orderedPanel", storage: "storagePanel",
    bulkInventory: "bulkInventoryPanel", activeSkus: "activeSkusPanel", deliveryAssignments: "deliveryAssignmentsPanel",
    productionRequirements: "productionRequirementsPanel", productionReadiness: "productionReadinessPanel",
    itemTasks: "itemTaskManagementPanel", employeeDirectory: "employeeDirectoryPanel",
    alertRecipients: "alertRecipientsPanel", batches: "batchTrackerPanel"
  };
  for (const [section, panel] of Object.entries(panels)) {
    await revealSection(page, section);
    await page.locator('#' + panel + '.active').waitFor();
    assert.equal(await page.locator(".admin-panel.active").count(), 1);
  }
  await revealSection(page, "storage");
  await page.locator("#storageCards").getByText("Production Storage", {exact: false}).first().waitFor();
  const reloadStorage = page.waitForResponse(response => new URL(response.url()).pathname === "/storage-locations" && response.ok());
  await page.locator("#storagePanel").getByRole("button", {name: "Refresh", exact: true}).click();
  await reloadStorage;
  await revealSection(page, "employeeDirectory");
  await page.getByRole("button", { name: /Edit employee name/ }).first().click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await revealSection(page, "itemTasks");
  await page.getByRole("button", { name: "Estimate Production Time" }).click();
  await page.locator("#productionEstimateDialog[open]").waitFor();
  await page.keyboard.press("Escape");
  await page.goto("/admin.html?tab=current-packages");
  await page.locator('[data-section="activeSkus"][aria-current="page"]').waitFor();
  await page.locator(".cp-tools").first().waitFor();
  await page.goto("/admin.html");
  await page.locator('#dailyReportGrid .daily-report-card').first().waitFor();
  assert.equal(await page.locator("[data-current-section]").textContent(), "Today’s Production");
  assert.deepEqual(await page.locator("#appNavigation details[open] > summary").allTextContents(), ["Daily Operations"]);
  await page.locator("#dailyReportGrid .daily-report-card.batches").click();
  await page.locator("#dailyReportFocus").waitFor();
  await page.locator("#dailyReportFocus").getByRole("button", {name:"Close", exact:true}).click();
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.screenshot({ path: path.join(artifacts, location + "-collapsed.png") });
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.screenshot({ path: path.join(artifacts, location + "-today.png") });
  await revealSection(page, "calendar");
  await page.locator("#adminCalendar .admin-calendar-day").first().waitFor();
  await page.locator("#adminCalendar").getByText("Sample Production Batch", { exact: false }).first().waitFor();
  await page.screenshot({ path: path.join(artifacts, location + "-desktop.png") });
  await page.evaluate(() => { window.print = () => {}; });
  await page.getByRole("button", { name: "Print View" }).click();
  assert.equal(await page.locator("body").evaluate(el => el.classList.contains("printing-admin-calendar")), true);
  await revealSection(page, "daily");
  assert.equal(await page.locator("body").evaluate(el => el.classList.contains("printing-admin-calendar")), false);
  assert.deepEqual(errors, []);
  const adminPhone = await browser.newContext({baseURL, viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true});
  await adminPhone.request.post("/access", {data: {code: adminCode}});
  const adminPage = await adminPhone.newPage();
  await adminPage.goto("/admin.html");
  await adminPage.locator("#dailyReportGrid .daily-report-card").first().waitFor();
  await adminPage.getByRole("button", {name: "Menu", exact: true}).click();
  await adminPage.locator(".app-nav-subgroup > summary").click();
  await adminPage.screenshot({path: path.join(artifacts, location + "-admin-mobile.png")});
  await revealSection(adminPage, "productionLabor");
  await adminPage.locator(".app-nav-dialog").waitFor({state: "hidden"});
  assert.equal(await adminPage.locator("[data-current-section]").textContent(), "Batch Sessions");
  await adminPhone.close();
  await desktop.close();

  const mobile = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await mobile.request.post("/access", { data: { code: employeeCode } });
  assert.equal((await mobile.request.get("/admin/shared-schedule")).status(), 403);
  assert.equal((await mobile.request.get("/ADMIN.HTML")).status(), 403);
  assert.equal((await mobile.request.get("/%61dmin.html")).status(), 403);
  const phone = await mobile.newPage();
  phone.on("pageerror", error => errors.push(error.message));
  await phone.goto("/");
  await phone.locator(".app-heading-brand strong").waitFor();
  assert.equal(await phone.locator(".app-heading-brand strong").textContent(), expected);
  assert.equal(await phone.locator("[data-section]").count(), 11);
  assert.equal(await phone.locator("#appNavigation").isVisible(), false);
  await phone.getByRole("button", { name: "Menu", exact: true }).click();
  assert.equal(await phone.locator("dialog").evaluate(el => el.open), true);
  await phone.screenshot({ path: path.join(artifacts, location + "-mobile-menu.png") });
  await phone.keyboard.press("Escape");
  await phone.locator("dialog").waitFor({ state: "hidden" });
  assert.equal(await phone.locator(".app-menu-button").evaluate(el => document.activeElement === el), true);
  await phone.screenshot({ path: path.join(artifacts, location + "-mobile.png") });

  const production = phone.locator("#productionTracking");
  const employee = production.locator("[data-employee]");
  const target = production.locator("[data-target]");
  await phone.waitForFunction(() => document.querySelector("#productionTracking [data-employee]").options.length > 1);
  await employee.selectOption({ index: 1 });
  await production.getByText("Ready to start", { exact: true }).waitFor();
  if (mode === "primary") {
    await target.selectOption("64e690e0-64fc-4d51-9545-cda522edd7f8");
    assert.match(await target.locator("option:checked").textContent(), /Batch 2|batch 2/);
  } else {
    assert.equal(await target.locator("option[data-batch]").count(), 0);
    await target.selectOption({ index: 1 });
  }
  await production.getByRole("button", { name: "Start Production", exact: true }).click();
  await production.locator("[data-current]").filter({ hasText: "Running" }).waitFor();
  assert.equal(await production.getByRole("button", { name: "Start Production", exact: true }).isVisible(), false);
  if (mode === "primary") {
    assert.match(await production.locator("[data-session-detail]").textContent(), /Batch 2.*250 units/);
    await production.getByRole("button", { name: "View Production Checklist" }).click();
    await production.getByRole("link", { name: /calendar checklists/ }).waitFor();
    const activeChecklist = phone.waitForResponse(response =>
      new URL(response.url()).pathname === "/production-progress/64e690e0-64fc-4d51-9545-cda522edd7f8");
    await target.selectOption({ index: 2 });
    assert.equal((await activeChecklist).ok(), true);
  }
  await production.getByRole("button", { name: "Pause", exact: true }).click();
  await production.locator("[data-current]").filter({ hasText: "Paused" }).waitFor();
  await phone.evaluate(() => window.scrollTo(0, 0));
  await phone.screenshot({ path: path.join(artifacts, location + "-active.png") });
  await phone.reload();
  await production.getByRole("button", { name: "Resume", exact: true }).click();
  await production.locator("[data-current]").filter({ hasText: "Running" }).waitFor();
  await phone.getByRole("button", { name: "Menu", exact: true }).click();
  await revealSection(phone, "taskTimer");
  await phone.locator("#taskTimerTab.active").waitFor();
  await phone.screenshot({ path: path.join(artifacts, location + "-optional-timer.png") });
  await phone.reload();
  await phone.locator("#taskTimerTab.active").waitFor();
  await phone.getByRole("button", { name: "Menu", exact: true }).click();
  await revealSection(phone, "tracker");
  await production.locator("[data-current]").filter({ hasText: "Running" }).waitFor();
  await target.selectOption({ index: 2 });
  await production.getByRole("button", { name: "Switch Production Item" }).click();
  await production.getByText("Activity saved.", { exact: true }).waitFor();
  await phone.getByText("More", { exact: true }).click();
  const switchLink = phone.locator("[data-app-switch]");
  const destination = other === "new-york" ? "https://manufacturing-tracker-ny.onrender.com/" : "https://manufacturing-tracker.onrender.com/";
  assert.equal(await switchLink.evaluate(el => el.href), destination);
  const confirm = once(phone, "dialog");
  const click = switchLink.click({ noWaitAfter: true });
  const [dialog] = await confirm;
  assert.match(dialog.message(), /active or awaiting confirmation/);
  await dialog.dismiss();
  await click;
  assert.equal(new URL(phone.url()).origin, baseURL);
  await phone.getByRole("button", { name: "Install Tracker " + location }).click();
  assert.equal(await phone.locator("#productionTrackerInstallTitle").textContent(), "Install Tracker " + location);
  await phone.locator("#productionTrackerInstallClose").click();
  await production.getByRole("button", { name: "Finish", exact: true }).click();
  await production.getByText("Production activity finished", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  await mobile.close();
}

(async () => {
  const data = await mkdtemp(path.join(tmpdir(), "stage1-databases-"));
  const artifacts = process.env.STAGE1_ARTIFACTS || await mkdtemp(path.join(tmpdir(), "stage1-previews-"));
  await mkdir(artifacts, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
  try {
    for (const [code, mode] of [["IL", "primary"], ["NY", "split"], ["NY", "single"]]) {
      const fixture = await startFixture(data, code, mode);
      try {
        const output = mode === "single" ? path.join(artifacts, "legacy-single") : artifacts;
        await mkdir(output, { recursive: true });
        await verify(browser, fixture, code, mode, output);
        console.log(code + " " + mode + " shell, authentication, navigation and installation passed");
      } finally {
        fixture.child.kill();
        if (fixture.child.exitCode === null && fixture.child.signalCode === null) await once(fixture.child, "exit");
      }
    }
    console.log("Preview directory: " + artifacts);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
