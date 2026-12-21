const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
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

async function startFixture(directory, code, mode, { restart = false, permanent = mode === "primary", extraEnv = {} } = {}) {
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));

  const primary = path.join(directory, code + "-" + mode + "-primary.sqlite");
  const shared = path.join(directory, code + "-" + mode + "-shared.sqlite");
  if (!restart && mode === "primary") {
    const db = new DatabaseSync(primary);
    db.exec("CREATE TABLE shared_schedule_authority(id INTEGER PRIMARY KEY, target_key TEXT, authority_id TEXT)");
    db.prepare("INSERT INTO shared_schedule_authority VALUES (1, ?, ?)").run(targetKey("file:" + shared), "synthetic-stage1");
    db.close();
  }

  const seed = restart ? null : new DatabaseSync(mode === "split" ? shared : primary);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const date = Object.fromEntries(parts.map(({type, value}) => [type, value]));
  const today = [date.year, date.month, date.day].join("-");
  const batch = { item: "Sample Production Batch", units: "500" };
  if (permanent) batch.batch_id = "1b8eff29-f331-4c80-8a41-8627c381ec87";
  const trackingBatch = { item: "Daytime Focus Micro Pump", units: "250" };
  if (permanent) trackingBatch.batch_id = "64e690e0-64fc-4d51-9545-cda522edd7f8";
  seed?.exec("CREATE TABLE schedule_days(schedule_date TEXT PRIMARY KEY, tasks TEXT, updated_at TEXT)");
  seed?.prepare("INSERT INTO schedule_days VALUES (?, ?, ?)").run(today, JSON.stringify({ batchHijnx: [batch, trackingBatch] }), today);
  if (seed && permanent) {
    const earlier = new Date(today + "T12:00:00Z");
    earlier.setUTCDate(earlier.getUTCDate() - 3);
    const dateKey = earlier.toISOString().slice(0, 10);
    const older = { ...trackingBatch, units: "125", batch_id: "e8e0788b-7581-45ae-a50c-46191325a64a" };
    seed.prepare("INSERT INTO schedule_days VALUES (?, ?, ?)").run(dateKey, JSON.stringify({ batchHijnx: [older] }), dateKey);
  }
  seed?.close();

  const env = {
    PATH: process.env.PATH, PORT: String(port), APP_LOCATION: code,
    ACCESS_CODE: employeeCode, ADMIN_ACCESS_CODE: adminCode, ACCESS_SESSION_SECRET: "local-stage1-only",
    TURSO_DATABASE_URL: "file:" + primary, TURSO_DATABASE_TOKEN: "synthetic-stage1", ...extraEnv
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
    if (await fetch(baseURL + "/app-version").then(r => r.ok, () => false)) return { child, baseURL, primary, shared: mode === "single" ? null : shared, getLog:()=>log };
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

async function configureChecklist(admin, { sequence = false } = {}) {
  const root = "/admin/production-requirements";
  async function request(method, route, data) {
    const response = await admin.fetch(root + route, { method, data });
    assert.ok(response.ok(), await response.text());
    return response.json();
  }
  const catalog = await request("GET", "");
  const item = catalog.items.find(entry => entry.name === "Daytime Focus Micro Pump");
  const task = catalog.tasks.find(entry => entry.name === "Counting (5's)");
  const draft = await request("POST", "/items/" + item.id + "/versions", { mode: "blank", requestId: randomUUID() });
  const route = "/versions/" + draft.id;
  const basis = { unit: "piece", confirmed: true };
  const requirement = { id: randomUUID(), name: task.name, phase: "Packaging", designation: "required",
    disposition: "included", reviewed: true, reviewNote: "Fixture", taskId: task.id, timingTaskId: task.id,
    handledPieceLabor: true, taskBasis: basis, timingBasis: basis, scheduleConversion: { method: "unit", factor: 1, rounding: "exact", confirmed: true },
    outputBasis: { unit: "other: group", confirmed: true }, outputSource: "handled",
    outputConversion: { method: "group", factor: 5, rounding: "down", confirmed: true }, labor: { method: "quantity" } };
  const config = { batchQuantity: 250, batchBasis: basis, effectiveDate: "2026-01-01",
    processConfirmed: true, processReview: "Fixture" };
  const earlier = {...requirement, id:randomUUID(), name:"Prepare first", phase:"Cooking"};
  const optional = {...requirement, id:randomUUID(), name:"Optional work", designation:"optional"};
  const last = {...requirement, id:randomUUID(), name:"Later work"};
  const requirements = sequence ? [earlier,optional,requirement,last] : [requirement];
  const saved = await request("PUT", route, { revision: draft.revision, config, requirements, requestId: randomUUID() });
  let approved = saved;
  for(const entry of requirements) approved = await request("POST", route + "/approve", {
    revision: approved.revision, requirementId: entry.id, source: "manual", seconds: 4,
    estimate: true, reason: "Fixture rate", requestId: randomUUID()
  });
  const profile = await request("POST", route + "/publish", {
    revision: approved.revision, reason: "Fixture published", requestId: randomUUID()
  });
  const batchId = "64e690e0-64fc-4d51-9545-cda522edd7f8";
  const candidates = await admin.get("/admin/production-forecasts/items/" + item.id + "/batches");
  const batch = (await candidates.json()).find(entry => entry.id === batchId);
  const forecast = await admin.post("/admin/production-forecasts/batches/" + batchId, { data: {
    versionId: profile.id, previousId: null, batchState: batch.state, basis: "piece", apply: sequence?[optional.id]:[], skip: [],
    purpose: "Fixture", requestId: randomUUID()
  } });
  assert.ok(forecast.ok(), await forecast.text());
  const details = "/admin/outstanding-production/batches/" + batchId;
  const model = await (await admin.get(details)).json();
  const line = model.batch.requirements.find(entry => entry.name === task.name);
  const linked = await admin.post(details + "/review", { data: {
    requestId: randomUUID(), revision: line.review?.revision || 0, requirementId: line.id, status: "ready",
    reason: "Fixture checklist relationship", checklistKey: "packaging"
  } });
  assert.ok(linked.ok(), await linked.text());
}

async function recordDetailedTimer(page, linked) {
  const timer = page.locator("#taskTimerTab");
  if (linked) {
    await timer.locator("#linkTaskToProduction").check();
  } else {
    await timer.locator("#employee").selectOption({ index: 1 });
  }
  await timer.locator("#item").selectOption({ label: "Daytime Focus Micro Pump" });
  await timer.locator("#task").selectOption({ index: 1 });
  const started = page.waitForResponse(response => new URL(response.url()).pathname === "/start"
    && response.request().method() === "POST");
  await timer.locator("#startBtn").click();
  const response = await started;
  assert.equal(response.ok(), true);
  assert.equal(Boolean(response.request().postDataJSON().production_session_id), linked);
  await timer.getByText("Timer started.", { exact: true }).waitFor();
  await timer.getByRole("button", { name: "Pause", exact: true }).click();
  await timer.getByRole("button", { name: "Resume", exact: true }).click();
  await timer.getByText("Timer resumed.", { exact: true }).waitFor();
  await timer.getByRole("button", { name: "Stop Timer", exact: true }).click();
  await timer.getByText("Timer stopped. Enter quantity, then save the entry.", { exact: true }).waitFor();
  await page.reload();
  const qty = timer.locator("#qty");
  await qty.fill("5");
  const saved = page.waitForResponse(result => new URL(result.url()).pathname === "/update-qty"
    && result.request().method() === "POST");
  await timer.getByRole("button", { name: "Save Entry", exact: true }).click();
  assert.equal((await saved).ok(), true);
}

function invoiceFixture(number) {
  const lines = ["WebstaurantStore", "Order Number: REVIEW-" + number,
    "Order Placed: December 11, 2026", "Expected Delivery: December 14, 2026", "Item Price Qty Total",
    "Synthetic Wire Shelf 4/Case $20.00 3 $60.00", "Subtotal: $60.00"];
  const stream = "BT /F1 12 Tf 60 730 Td " + lines.map(line => "(" + line + ") Tj").join(" 0 -22 Td ") + " ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream"
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += (index + 1) + " 0 obj\n" + object + "\nendobj\n";
  }
  const crossReference = pdf.length;
  pdf += "xref\n0 6\n0000000000 65535 f \n" +
    offsets.map(offset => String(offset).padStart(10,"0") + " 00000 n \n").join("") +
    "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + crossReference + "\n%%EOF";
  return {name:"invoice-" + number + ".pdf", mimeType:"application/pdf", buffer:Buffer.from(pdf)};
}

async function verifyLaborWorkspace(browser, fixture, location, mode, artifacts) {
  const query = new DatabaseSync(fixture.primary);
  const tagged = query.prepare("SELECT id, name FROM employee_choices WHERE active=1 ORDER BY id LIMIT 3").all();
  const item = query.prepare("SELECT id, name FROM items WHERE name='Daytime Focus Micro Pump'").get();
  const task = query.prepare("SELECT id FROM tasks ORDER BY id LIMIT 1").get();
  const finished = new Date(Date.now() - 3600000).toISOString();
  const started = new Date(Date.parse(finished) - 1800000).toISOString();
  const time = new Date().toISOString();
  const date = require("../../server/production-labor").centralDay(new Date(started));
  const insertSession = query.prepare(`INSERT INTO production_labor_sessions
    (id,employee_id,employee_name,item_id,item_name,started_at,finished_at,paused_at,active_ms,status,source,created_at,updated_at,notes,review_status)
    VALUES (?,?,?,?,?,?,?,?,?,?, 'timer',?,?,?,?)`);
  const completed = randomUUID();
  insertSession.run(completed, tagged[0].id, tagged[0].name, item.id, item.name, started, finished, null, 1800000,
    "finished", started, finished, "Synthetic review fixture", "pending");
  insertSession.run(randomUUID(), tagged[1].id, tagged[1].name, item.id, item.name, started, null, null, 0,
    "running", started, started, "Synthetic running fixture", "none");
  insertSession.run(randomUUID(), tagged[2].id, tagged[2].name, item.id, item.name, started, null, finished, 1800000,
    "paused", started, finished, "Synthetic paused fixture", "none");
  const log = query.prepare(`INSERT INTO time_logs(item_id,task_id,employee,work_date,start_time,end_time,duration_seconds,quantity,paused_seconds,notes)
    VALUES (?,?,?,?,?,?,120,0,1,'Synthetic attribution fixture')`).run(item.id, task.id, tagged[0].name, date, started,
    new Date(Date.parse(started) + 121000).toISOString()).lastInsertRowid;
  query.prepare("INSERT INTO production_task_links VALUES (?,?,?,?,?,?)")
    .run(log, tagged[0].id, completed, time, randomUUID(), "synthetic");
  query.close();

  for (const [screen, viewport] of [["desktop", {width:1440,height:900}], ["mobile",{width:390,height:844}]]) {
    const context = await browser.newContext({ baseURL: fixture.baseURL, viewport, isMobile: screen === "mobile", hasTouch: screen === "mobile" });
    await context.request.post("/access",{data:{code:adminCode}});
    const page = await context.newPage();
    await page.goto("/admin.html");
    const running = page.locator('[data-operations="activity"]').getByRole("link", {name:/Synthetic|running/i}).first();
    await running.click();
    await page.locator("#productionLaborPanel.active").waitFor();
    assert.equal(await page.locator('#productionLaborPanel select[name="status"]').inputValue(), "running");
    await page.goto("/admin.html#section=labor");
    await page.reload();
    const sessions = page.locator("#productionLaborPanel");
    await sessions.getByRole("heading", {name:"Batch Sessions"}).waitFor();
    await sessions.getByText(/Synthetic running fixture/).waitFor();
    assert.match(await sessions.textContent(), /provisional active.*paused/s);
    await page.screenshot({path:path.join(artifacts, location + "-labor-sessions-" + screen + ".png"),fullPage:true});
    await sessions.getByRole("link", {name:"Labor Review",exact:true}).click();
    await page.locator("#detailedTimingReviewCount").getByText(/flagged entries/).waitFor();
    await page.screenshot({path:path.join(artifacts, location + "-labor-review-" + screen + ".png"),fullPage:true});
    await page.goto("/admin.html#section=entries");
    await page.locator("#entriesPanel.active").getByRole("heading",{name:"Detailed Timing History"}).waitFor();
    await page.locator("#table").getByText("Daytime Focus Micro Pump",{exact:false}).first().waitFor();
    await page.screenshot({path:path.join(artifacts, location + "-labor-history-" + screen + ".png"),fullPage:true});
    if (mode === "primary" && screen === "desktop") {
      const downloads = page.waitForEvent("download");
      await page.getByRole("button",{name:"Export CSV",exact:true}).click();
      assert.match((await downloads).suggestedFilename(), /\.csv$/);
      const sessionReport = "/admin/production-labor?" + new URLSearchParams({from:date,to:date});
      const beforeAttribution = (await (await context.request.get(sessionReport)).json()).totals;
      await page.goto("/admin.html#section=review&queue=attribution");
      const review = page.locator("#taskAttributionReview");
      await review.locator('input[name="from"]').fill(date);
      await review.locator('input[name="to"]').fill(date);
      await review.getByRole("button",{name:"Apply Filters"}).click();
      const card = review.locator(".production-session").filter({hasText:"#"+log});
      await card.getByRole("button",{name:"Review Attribution"}).click();
      await card.getByLabel("Review reason").fill("Synthetic exclusion review");
      await card.getByRole("button",{name:"Save Attribution Review"}).click();
      await review.getByText(/Attribution decision saved/).waitFor();
      const afterAttribution = (await (await context.request.get(sessionReport)).json()).totals;
      assert.deepEqual(afterAttribution, beforeAttribution);
      await page.screenshot({path: path.join(artifacts, location + "-labor-attribution.png"), fullPage:true});
      await page.goto("/admin.html#section=productionLabor&status=review");
      assert.equal(await sessions.locator('select[name="status"]').inputValue(),"review");
      await sessions.locator('input[name="from"]').fill(date);
      await sessions.locator('input[name="to"]').fill(date);
      await sessions.getByRole("button",{name:"Apply Filters"}).click();
      const record = sessions.locator(".production-session").filter({hasText:"Synthetic review fixture"});
      await record.getByRole("button",{name:"Review Correction"}).click();
      await record.getByLabel("Correction or review reason").fill("Synthetic reviewed original interval");
      await record.getByRole("button",{name:"Preview Correction"}).click();
      await record.getByText("No session overlap found.",{exact:true}).waitFor();
      await record.getByRole("button",{name:"Save Correction"}).click();
      await sessions.getByText(/Correction saved with the original activity history/).waitFor();
      await page.goto("/admin.html#section=review");
      const flagged = page.locator(".flagged-entry-row").filter({hasText:"Synthetic attribution fixture"});
      await flagged.getByRole("button",{name:"Dismiss",exact:true}).click();
      await page.getByText("Entry moved to entries of concern.",{exact:true}).waitFor();
      const audit = new DatabaseSync(fixture.primary,{readOnly:true});
      const retained = audit.prepare("SELECT duration_seconds,quantity,concern_dismissed_at FROM time_logs WHERE id=?").get(log);
      assert.equal(retained.duration_seconds,120);
      assert.equal(retained.quantity,0);
      assert.ok(retained.concern_dismissed_at);
      const evidence = audit.prepare("SELECT decision,reason FROM production_task_link_reviews WHERE log_id=?").get(log);
      assert.equal(evidence.decision,"exclude");
      const correction = JSON.parse(audit.prepare("SELECT details FROM production_activity_events WHERE session_id=? AND action='correction'").get(completed).details);
      assert.equal(correction.prior.started_at,started);
      assert.equal(correction.prior.finished_at,finished);
      audit.close();
      await page.route("**/admin/flagged-entries", route => route.fulfill({status:503,body:"Synthetic outage"}));
      const unavailable = page.waitForResponse(response =>
        new URL(response.url()).pathname === "/admin/flagged-entries" && response.status() === 503);
      await page.locator(".flagged-review-actions").getByRole("button", {name:"Refresh"}).click();
      await unavailable;
      await page.locator("#detailedTimingReviewCount").getByText("Flagged entry count unavailable.").waitFor();
    }
    await context.close();
  }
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
  await page.goto("/admin.html#section=overview");
  await page.getByRole("link",{name:"Daily Labor Roster",exact:true}).click();
  await page.getByText(/Daily Labor Roster · /).waitFor();
  await page.getByText("Driving deductions · Unknown",{exact:true}).waitFor();
  await page.goto("/admin.html#section=calendar");
  const database = await (await desktop.request.get("/admin/database-status")).json();
  assert.equal(database.database.url, undefined);
  assert.equal(database.database.path, undefined);
  assert.equal(await page.locator("[data-section]").count(), 21);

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
  const databases = [fixture.primary, fixture.shared].filter(Boolean).map(file => new DatabaseSync(file, {readOnly:true}));
  const versions = databases.map(db => db.prepare("PRAGMA data_version").get().data_version);
  const requests = [];
  const onRequest = req => requests.push([req.method(),new URL(req.url()).pathname]);
  page.on("request", onRequest);
  await page.goto("/admin.html");
  const overview = page.locator("#operationsOverviewPanel");
  await overview.getByText("2 scheduled cooks", {exact: true}).waitFor();
  assert.equal(await page.locator("[data-current-section]").textContent(), "Operations Overview");
  assert.equal((await desktop.request.get("/admin/operations-overview/activity")).status(), 200);
  assert.match(await overview.locator('[data-operations="capacity"]').textContent(), /Unknown/);
  assert.match(await overview.locator('[data-operations="publication"]').textContent(), mode === "primary" ? /current/ : /Legacy/);
  await page.waitForFunction(() => !document.querySelector("[data-operations-refresh]").disabled);
  await page.screenshot({path:path.join(artifacts, location + "-overview-desktop.png"),fullPage:true});
  await page.route("**/admin/operations-overview/capacity", route => route.fulfill({ status: 503, json: {} }));
  await overview.getByRole("button", {name:"Refresh overview"}).click();
  await overview.locator('[data-operations="capacity"]').getByText("Unavailable. Refresh to retry.").waitFor();
  await overview.getByText("2 scheduled cooks", {exact: true}).waitFor();
  assert.ok(requests.every(([method, route]) => method === "GET" && !["/storage-locations", "/schedule"].includes(route)));
  assert.deepEqual(databases.map(db => db.prepare("PRAGMA data_version").get().data_version), versions);
  databases.forEach(db => db.close());
  page.off("request", onRequest);
  await page.unroute("**/admin/operations-overview/capacity");
  await overview.getByRole("button", {name:"Import invoice PDFs"}).click();
  await page.locator("#orderedPanel.active").waitFor();
  await page.waitForFunction(() => document.activeElement.id === "ordered_import_pdf");
  assert.equal(await page.locator("#ordered_import_pdf").getAttribute("multiple") !== null, true);
  if (mode === "primary") {
    const importer = page.locator(".ordered-import-action .ordered-actions button");
    await page.locator("#ordered_import_department").fill("Synthetic fixture");
    await page.locator("#ordered_import_pdf").setInputFiles(invoiceFixture(1));
    await importer.click();
    await page.locator("#orderedImportResult").getByText(/Imported 1 of 1 PDFs/).waitFor();
    await page.waitForFunction(() => !document.querySelector(".ordered-import-action .ordered-actions button").disabled);
    await page.locator("#ordered_import_pdf").setInputFiles([invoiceFixture(2), invoiceFixture(3)]);
    await importer.click();
    await page.locator("#orderedImportResult").getByText(/Imported 2 of 2 PDFs/).waitFor();
    await page.waitForFunction(() => !document.querySelector(".ordered-import-action .ordered-actions button").disabled);
    const orders = await (await desktop.request.get("/ordered-items")).json();
    assert.equal(orders.filter(row => row.item_name.includes("Synthetic Wire Shelf") && row.package_qty === 3 && row.units_per_package === 4).length, 3);
  }

  await page.goBack();
  await overview.getByText("2 scheduled cooks", {exact: true}).waitFor();
  await overview.getByRole("button", {name:"Inventory intake"}).click();
  await page.locator("#adminManualReceivedWindow").waitFor();
  await page.locator("#adminManualReceivedWindow .ordered-modal-close").click();
  await revealSection(page, "daily");
  await page.locator('#dailyReportGrid .daily-report-card').first().waitFor();
  assert.equal(await page.locator("[data-current-section]").textContent(), "Today’s Production");
  assert.ok((await page.locator("#appNavigation details[open] > summary").allTextContents()).includes("Daily Operations"));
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
  await adminPage.locator("#operationsOverviewPanel").getByText("2 scheduled cooks", {exact: true}).waitFor();
  await adminPage.waitForFunction(() => !document.querySelector("[data-operations-refresh]").disabled);
  await adminPage.screenshot({path:path.join(artifacts, location + "-overview-mobile.png"),fullPage:true});
  if (mode === "primary") {
    const pub = adminPage.locator('[data-operations="publication"]');
    const refreshOverview = adminPage.getByRole("button", {name: "Refresh overview"});
    const date = (await (await adminPhone.request.get("/admin/operations-overview/publication")).json()).date;
    const pendingPublication = route => route.fulfill({json:{date, readAt:new Date().toISOString(), data:{stale:true,pendingDates:[date]}}});
    await adminPage.route("**/admin/operations-overview/publication", pendingPublication);
    await refreshOverview.click();
    await pub.getByText(/awaiting|publication pending/).waitFor();
    await adminPage.unroute("**/admin/operations-overview/publication", pendingPublication);
    await adminPage.route("**/admin/operations-overview/publication", route => route.fulfill({status:503,json:{}}));
    await refreshOverview.click();
    await pub.getByText(/Publication status unavailable/).waitFor();
  }

  await adminPage.getByRole("button", {name: "Menu", exact: true}).click();
  await adminPage.locator(".app-nav-subgroup > summary").click();
  await adminPage.screenshot({path: path.join(artifacts, location + "-admin-mobile.png")});
  await revealSection(adminPage, "productionLabor");
  await adminPage.locator(".app-nav-dialog").waitFor({state: "hidden"});
  assert.equal(await adminPage.locator("[data-current-section]").textContent(), "Batch Sessions");
  await adminPhone.close();
  if (mode === "primary") await configureChecklist(desktop.request);
  await page.goto("/");
  await page.locator("#productionTracking [data-employee]").waitFor();
  await page.screenshot({ path: path.join(artifacts, location + "-employee-desktop.png") });
  await desktop.close();

  const mobile = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await mobile.request.post("/access", { data: { code: employeeCode } });
  assert.equal((await mobile.request.get("/admin/shared-schedule")).status(), 403);
  assert.equal((await mobile.request.get("/admin/operations-overview/production")).status(), 403);
  const dailyLabor = await (await mobile.request.get("/daily-labor-overview")).json();
  assert.equal(dailyLabor.location, location);
  assert.equal(typeof dailyLabor.neededHours, "number");
  assert.equal(Object.hasOwn(dailyLabor, "workers"), false);
  assert.equal((await mobile.request.post("/daily-labor-overview", { data: {} })).status(), 404);
  assert.equal((await mobile.request.get("/ADMIN.HTML")).status(), 403);
  assert.equal((await mobile.request.get("/%61dmin.html")).status(), 403);
  const phone = await mobile.newPage();
  phone.on("pageerror", error => errors.push(error.message));
  await phone.goto("/");
  await phone.locator(".app-heading-brand strong").waitFor();
  assert.equal(await phone.locator(".app-heading-brand strong").textContent(), expected);
  assert.equal(await phone.locator("[data-section]").count(), 12);
  assert.equal(await phone.locator("#appNavigation").isVisible(), false);
  await phone.getByRole("button", { name: "Menu", exact: true }).click();
  assert.equal(await phone.locator(".app-nav-dialog").evaluate(el => el.open), true);
  await phone.screenshot({ path: path.join(artifacts, location + "-mobile-menu.png") });
  await phone.keyboard.press("Escape");
  await phone.locator(".app-nav-dialog").waitFor({ state: "hidden" });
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
    assert.match(await target.locator('option[value="e8e0788b-7581-45ae-a50c-46191325a64a"]').textContent(), /125 units.*Outstanding/);
  } else {
    assert.equal(await target.locator("option[data-batch]").count(), 0);
    await target.selectOption({ index: 1 });
  }
  const startProduction = production.getByRole("button", { name: "Start Production", exact: true });
  if (mode === "primary") {
    const ids = [];
    const failOnce = async route => {
      const body = route.request().postDataJSON();
      assert.equal(body.phase, null);
      ids.push(body.request_id);
      if (ids.length === 1) await route.abort();
      else await route.continue();
    };
    await phone.route("**/production-labor/transition", failOnce);
    await startProduction.click();
    await production.locator("[data-feedback]").filter({ hasText: /Failed to fetch|NetworkError/ }).waitFor();
    await production.getByText("Ready to start", { exact: true }).waitFor();
    await mobile.setOffline(true);
    const reconnect = phone.waitForResponse(response =>
      new URL(response.url()).pathname === "/production-labor/options" && response.ok());
    await mobile.setOffline(false);
    await reconnect;
    await production.getByText("Ready to start", { exact: true }).waitFor();
    await startProduction.click();
    await production.locator("[data-current]").filter({ hasText: "Running" }).waitFor();
    assert.deepEqual(ids, [ids[0], ids[0]]);
    await phone.unroute("**/production-labor/transition", failOnce);
  } else {
    await startProduction.click();
  }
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
    await production.getByText(/Packaging · Counting/).click();
    const update = phone.waitForResponse(response => new URL(response.url()).pathname.startsWith("/production-progress/")
      && response.request().method() === "POST");
    await production.getByRole("button", { name: "Confirm Requirement Complete" }).click();
    const confirmation = await update;
    assert.ok(confirmation.ok(), await confirmation.text());
    const replay = await mobile.request.post(new URL(confirmation.url()).pathname, { data: confirmation.request().postDataJSON() });
    assert.ok(replay.ok() || replay.status() === 409, await replay.text());
    const db = new DatabaseSync(fixture.primary, { readOnly: true });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM production_checklist_observations").get().n, 1);
    db.close();
    await production.getByRole("link", { name: /calendar checklists/ }).click();
    const batchCard = phone.locator("#dailyCompletedBatches .production-worklist-card").filter({ hasText: "250 units" });
    await phone.locator("#dailyCompletedBatchCount").click();
    await batchCard.getByText("1 of 1 required tasks complete",{exact:true}).waitFor();
    await batchCard.getByText("View Checklist",{exact:true}).click();
    await batchCard.getByText(/Counting.*Completed/).waitFor();
    const recovered = phone.waitForResponse(response => new URL(response.url()).pathname.startsWith("/production-labor/active/"));
    await phone.locator("[data-active-production]").click();
    await recovered;
    await production.locator("[data-current]").filter({ hasText: "Running" }).waitFor();
  }
  const employeeId = await employee.inputValue();
  await production.locator("[data-phase]").selectOption("processing");
  await production.getByRole("button", { name: "Change Phase" }).click();
  await production.locator("[data-session-detail]").filter({ hasText: "Phase: processing" }).waitFor();
  await employee.selectOption({ index: 2 });
  await production.getByText("Ready to start", { exact: true }).waitFor();
  assert.equal(await phone.locator("[data-active-production]").isVisible(), false);
  await employee.selectOption(employeeId);
  await production.locator("[data-session-detail]").filter({ hasText: "Phase: processing" }).waitFor();
  await production.getByRole("button", { name: "Pause", exact: true }).click();
  await production.locator("[data-current]").filter({ hasText: "Paused" }).waitFor();
  await phone.evaluate(() => window.scrollTo(0, 0));
  await phone.screenshot({ path: path.join(artifacts, location + "-active.png") });
  await phone.reload();
  await production.getByRole("button", { name: "Resume", exact: true }).click();
  await production.locator("[data-current]").filter({ hasText: "Running" }).waitFor();
  if (location === "IL") {
    assert.equal(await production.locator("[data-detailed-tool]").isVisible(), false);
    await phone.evaluate(() => { openDetailedTimerForProduction(document.querySelector("#productionTracking [data-employee] option:checked").textContent); });
  } else {
    await production.getByRole("button", { name: "Optional Detailed Task Timer", exact: true }).click();
  }
  await phone.locator("#taskTimerTab.active").waitFor();
  const sessionLink = phone.locator("[data-active-production]");
  await sessionLink.filter({ hasText: "Running" }).waitFor();
  await phone.screenshot({ path: path.join(artifacts, location + "-session-indicator.png") });
  if (mode === "primary") await recordDetailedTimer(phone, true);
  await phone.screenshot({ path: path.join(artifacts, location + "-optional-timer.png") });
  await phone.reload();
  await phone.locator("#taskTimerTab.active").waitFor();
  await sessionLink.click();
  await production.locator("[data-current]").filter({ hasText: "Running" }).waitFor();
  assert.equal(await sessionLink.isVisible(), false);
  if (mode === "primary") await target.selectOption("e8e0788b-7581-45ae-a50c-46191325a64a");
  else await target.selectOption({ index: 2 });
  await production.getByRole("button", { name: "Switch Production Item" }).click();
  await production.getByText("Activity saved.", { exact: true }).waitFor();
  if (mode === "primary") assert.match(await production.locator("[data-session-detail]").textContent(), /125 units/);
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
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
  if (mode === "primary") {
    await phone.evaluate(() => { location.hash = "section=taskTimer"; });
    await recordDetailedTimer(phone, false);
  }
  for (const [section, panel] of Object.entries({
    daily: "dailyTab", dailyLaborOverview: "dailyLaborOverviewTab", schedule: "scheduleTab", ordered: "orderedTab", storage: "storagePanel",
    bulkInventory: "bulkInventoryPanel", activeSkus: "activeSkusTab", deliveryAssignments: "deliveryAssignmentsPanel",
    ...(location === "IL" ? {} : { calculator: "calculatorTab" }), phCalculator: "phCalculatorTab"
  })) {
    await phone.getByRole("button", { name: "Menu", exact: true }).click();
    await revealSection(phone, section);
    await phone.locator("#" + panel + ".active").waitFor();
    if (section === "ordered") await phone.getByRole("heading", { name: "Ordered Items and Receiving", exact: true }).waitFor();
  }
  if (location === "IL") await phone.evaluate(() => { location.hash = "section=calculator"; });
  else await phone.goBack();
  await phone.locator("#calculatorTab.active").waitFor();
  await phone.locator(".calc-bulk-type").first().selectOption({ label: "Mold(10g 1pk)" });
  await phone.locator(".calc-bulk-count").first().fill("2");
  assert.equal(await phone.locator("#calcGrandTotal").textContent(), "80");
  if (location === "IL") await phone.evaluate(() => { location.hash = "section=phCalculator"; });
  else await phone.goForward();
  await phone.locator("#phCalculatorTab.active").waitFor();
  await phone.locator("#phHighBatchSize").fill("1000");
  await phone.locator("#phHighSolutionAdded").fill("2");
  assert.equal(await phone.locator("#phHighBatchAddition").textContent(), "20 g");
  await phone.evaluate(() => window.scrollTo(0, 0));
  await phone.getByRole("button", { name: "Reset Defaults" }).click();
  assert.equal(await phone.locator("#phHighSolutionAdded").inputValue(), "0");
  await phone.locator("#alertToggle").click();
  assert.equal(await phone.locator("#alertPanel").isVisible(), true);
  assert.deepEqual(errors, []);
  await mobile.close();
  await verifyLaborWorkspace(browser, fixture, location, mode, artifacts);
}

module.exports = { startFixture, revealSection, invoiceFixture, configureChecklist };

if (require.main === module) (async () => {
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
