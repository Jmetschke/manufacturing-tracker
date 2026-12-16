const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { strToU8, zipSync } = require('fflate');
const { readOrderPdfLines } = require('../../server/order-pdf');
const { centralDay } = require('../../server/production-labor');
const { start, rows, stable } = require('./integrated-operations.cjs');
const { startFixture, revealSection, invoiceFixture } = require('./application-shell.cjs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');

const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const day = '2026-12-14';
const today = centralDay(new Date());
const tomorrow = new Date(Date.parse(today) + 86400000).toISOString().slice(0, 10);
const repo = path.resolve(__dirname, '../..');
const headers = ['Quantity', 'Item', 'Tag', 'Production Batch Number', 'Source Production Batch',
  'Location', 'Unit Of Measure', 'Expiration Date', 'Use-By Date', 'Packaged Date', 'Source Package(s)'];
const packages = [
  ['600', 'Fixture Package', 'FIX-PARENT', 'Fixture batch', '', 'Fixture Room', 'ea', '2027-10-10', '', day, ''],
  ['25', 'Fixture Package', 'FIX-CHILD', '', 'Fixture batch', 'Fixture Room', 'ea', '', '', day, 'FIX-PARENT']
];

function workbook(rows) {
  const sheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const content = rows.map((row, i) => '<row>' + row.map((value, j) => {
    const safe = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
    return '<c r="' + String.fromCharCode(65 + j) + (i + 1) + '" t="inlineStr"><is><t>' + safe + '</t></is></c>';
  }).join('') + '</row>').join('');
  const files = {
    'xl/workbook.xml': '<workbook xmlns="' + sheet + '" xmlns:r="' + office + '"><sheets><sheet name="Packages" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + office + '/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet xmlns="' + sheet + '"><dimension ref="A1:K' + rows.length + '"/><sheetData>' + content + '</sheetData></worksheet>'
  };
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, data]) => [name, strToU8(data)]))));
}

async function json(response, expected = 200) {
  const body = await response.text();
  assert.equal(typeof response.status === 'function' ? response.status() : response.status, expected, body);
  return JSON.parse(body);
}

async function invoiceParity(root, file) {
  let app = await start(root, file);
  const history = [];
  const orderRows = () => rows(file, 'ordered_items').map(stable);
  try {
    const before = orderRows();
    assert.equal(before.length, 0);
    const upload = number => app.request('/ordered-items/import-pdf?department=Fixture', 'POST',
      invoiceFixture(number).buffer, 'application/pdf').then(response => json(response, 201));
    const first = await upload(1);
    const duplicate = await upload(1);
    assert.notEqual(first.ids[0], duplicate.ids[0]);
    for (const number of [2, 3]) await upload(number);
    const imported = orderRows();
    assert.equal(imported.length, 4);
    assert.ok(imported.every(row => row.package_qty === 3 && row.units_per_package === 4));
    history.push(imported);
    const id = first.ids[0];
    const original = imported.find(row => row.id === id);
    const readMappings = () => app.request('/admin/inventory/mappings').then(response => json(response));
    assert.ok((await readMappings()).unmapped.some(row => row.description === original.original_description));
    const standard = await app.request('/inventory/standard-items', 'POST', { name: 'Fixture matched shelf' }).then(response => json(response));
    await app.request('/admin/inventory/mappings', 'POST', {
      vendor: original.original_supplier, description: original.original_description, standard_item_id: standard.id
    }).then(response => json(response));
    assert.equal((await readMappings()).mappings[0].standard_item_id, standard.id);
    assert.deepEqual(orderRows(), imported);
    const corrected = { ...original, item_name: 'Fixture corrected shelf', package_qty: 5, units_per_package: 6 };
    await app.request('/ordered-items/' + id, 'PUT', corrected).then(response => json(response));
    const edit = orderRows().find(row => row.id === id);
    assert.equal(edit.original_description, original.original_description);
    assert.equal(edit.package_qty * edit.units_per_package, 30);
    await app.stop();
    app = await start(root, file);
    const persisted = await app.request('/ordered-items').then(response => json(response));
    assert.equal(persisted.find(row => row.id === id).item_name, corrected.item_name);
    history.push(orderRows(), (await readMappings()).mappings.map(stable));
    return history;
  } finally { await app.stop(); }
}

async function stop(fixture) {
  if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) return;
  const ended = once(fixture.child, 'exit');
  fixture.child.kill();
  await ended;
}

async function printOutput(page, artifacts, name, expected, popup) {
  const bytes = await page.pdf({ path: path.join(artifacts, name + '.pdf'),
    printBackground: true, preferCSSPageSize: true });
  const lines = await readOrderPdfLines(bytes);
  const text = lines.join(' ');
  for (const entry of expected) assert.ok(text.includes(entry), name + ': ' + text.slice(0, 600));
  assert.ok(!text.includes('Print / Save PDF'));
  if (popup) await page.close();
  else await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  return text;
}

async function login(browser, fixture, admin, mobile = false) {
  const context = await browser.newContext({
    baseURL: fixture.baseURL, permissions: [], acceptDownloads: true,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 950 },
    isMobile: mobile, hasTouch: mobile
  });
  await json(await context.request.post('/access', {
    data: { code: admin ? 'synthetic-stage1-admin' : 'synthetic-stage1-employee' }
  }));
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(admin ? '/admin.html' : '/');
  await page.waitForLoadState('networkidle');
  return { context, page };
}

async function bulkBrowser(page, fixture) {
  const panel = page.locator('#bulkInventoryPanel');
  const dialog = panel.getByRole('dialog');
  const save = async () => {
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  };
  await revealSection(page, 'bulkInventory');
  for (const location of ['Fixture Shelf A', 'Fixture Shelf B']) {
    await panel.getByRole('button', { name: 'Add Location', exact: true }).click();
    await dialog.getByLabel('Location', { exact: true }).fill(location);
    await save();
    await panel.getByRole('heading', { name: location, exact: true }).waitFor();
  }
  const source = panel.locator('article[data-bulk-location]').filter({ hasText: 'Fixture Shelf A' });
  await source.getByRole('button', { name: 'View All' }).click();
  await panel.getByRole('button', { name: 'Edit Location', exact: true }).click();
  await dialog.getByLabel('Location', { exact: true }).fill('Fixture Shelf A Revised');
  await save();
  await source.getByRole('heading', { name: 'Fixture Shelf A Revised' }).waitFor();
  const item = await json(await page.request.post('/bulk-inventory/definition', { data: { name: 'Fixture Bulk Flour' } }));
  await page.reload();
  await page.waitForLoadState('networkidle');
  for (const [location, notes] of [['Fixture Shelf A Revised', 'Keep sealed'], ['Fixture Shelf B', 'Open carton']]) {
    await panel.getByRole('button', { name: 'Add Inventory', exact: true }).click();
    await dialog.getByLabel('Bulk item', { exact: true }).selectOption(String(item.id));
    await dialog.getByLabel('Location', { exact: true }).selectOption({ label: location });
    await dialog.getByLabel('Batch Date', { exact: true }).fill(day);
    await dialog.getByLabel('QTY', { exact: true }).fill('5');
    await dialog.getByLabel('Notes', { exact: true }).fill(notes);
    await save();
    await panel.locator('[data-bulk-location]').filter({ hasText: location }).getByText('1 inventory instances').waitFor();
  }
  if (!await panel.locator('[data-bulk-expanded]').isVisible()) await source.getByRole('button', { name: 'View All' }).click();
  const card = panel.locator('[data-bulk-instance]').filter({ hasText: 'Keep sealed' });
  await card.locator('summary').click();
  await card.getByRole('button', { name: 'Edit Inventory', exact: true }).click();
  await dialog.getByLabel('QTY', { exact: true }).fill('7');
  await save();
  await card.getByText('QTY · 7').waitFor();
  const handle = card.getByRole('button', { name: 'Drag to Location' });
  const target = panel.locator('[data-bulk-location]').filter({ hasText: 'Fixture Shelf B' });
  await handle.scrollIntoViewIfNeeded();
  const down = await handle.boundingBox();
  await page.mouse.move(down.x + down.width / 2, down.y + down.height / 2);
  await page.mouse.down();
  await target.scrollIntoViewIfNeeded();
  const up = await target.boundingBox();
  await page.mouse.move(up.x + up.width / 2, up.y + up.height / 2, { steps: 8 });
  await target.locator('xpath=self::*[contains(@class,"bulk-drop-target")]').waitFor({ state: 'attached' });
  await page.mouse.up();
  await target.getByText('2 inventory instances').waitFor();
  assert.deepEqual(rows(fixture.primary, 'bulk_instances').map(row => row.quantity), [7, 5]);
  const movements = rows(fixture.primary, 'bulk_movements');
  assert.equal(movements.length, 3);
  assert.equal(movements.at(-1).to_location, 'Fixture Shelf B');
}

async function deliveryBrowser(page, fixture) {
  await revealSection(page, 'deliveryAssignments');
  const panel = page.locator('#deliveryAssignmentsPanel');
  await panel.getByRole('navigation', { name: 'Delivery days' }).waitFor();
  for (const [date, driver] of [[today, 'Today fixture driver'], [tomorrow, 'Tomorrow fixture driver']]) {
    await panel.getByRole('button', { name: 'Add Delivery' }).click();
    const draft = panel.locator('[data-delivery-date="' + today + '"] form').last();
    await draft.locator('[name="date"]').fill(date);
    await draft.locator('[name="driver"]').fill(driver);
    await draft.locator('[name="van"]').fill('Fixture van');
    await draft.locator('[name="departureTime"]').fill('08:00');
    await draft.locator('tbody input[type="text"]').first().fill('Fixture stop');
    await draft.locator('tbody input[type="time"]').first().fill('09:00');
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/delivery-assignments/card');
    await draft.getByRole('button', { name: 'Save Delivery' }).click();
    assert.ok((await saved).ok());
    await panel.locator('input[name="driver"]').filter({ visible: true }).last().waitFor();
  }
  await panel.locator('[data-delivery-date="' + today + '"]').waitFor({ state: 'hidden' });
  assert.equal(await panel.locator('input[name="driver"]:visible').first().inputValue(), 'Tomorrow fixture driver');
  await panel.getByRole('button', { name: 'Previous day' }).click();
  assert.equal(await panel.locator('input[name="driver"]:visible').first().inputValue(), 'Today fixture driver');
  await panel.getByRole('button', { name: 'Next day' }).click();
  assert.equal(await panel.locator('input[name="driver"]:visible').first().inputValue(), 'Tomorrow fixture driver');
  assert.equal(rows(fixture.primary, 'delivery_assignments').length, 2);
}

async function baselinePrint(browser, root, file, schedule, artifacts) {
  const app = await start(root, file);
  const context = await browser.newContext({ baseURL: app.baseURL, viewport: { width: 1366, height: 950 } });
  try {
    const db = new DatabaseSync(file, { timeout: 5000 });
    try {
      for (const row of schedule) {
        db.prepare('INSERT INTO schedule_days(schedule_date,tasks,updated_at) VALUES (?,?,?)').run(row.schedule_date, row.tasks, row.updated_at);
      }
    } finally { db.close(); }
    await json(await context.request.post('/access', { data: { code: 'synthetic-admin' } }));
    const page = await context.newPage();
    await page.goto('/admin.html');
    await page.waitForLoadState('networkidle');
    await page.evaluate(() => showAdminTab('calendar'));
    await page.locator('#adminCalendar').getByText('Sample Production Batch', { exact: false }).first().waitFor();
    await page.evaluate(() => { window.print = () => {}; });
    await page.getByRole('button', { name: 'Print View' }).click();
    const text = await printOutput(page, artifacts, 'baseline-production-calendar', ['Sample Production', '500 units']);
    assert.ok(text.includes('Move Cook'));
    console.log('Calendar print also includes Move Cook controls in the approved baseline.');
  } finally {
    await context.close();
    await app.stop();
  }
}

async function packagesAndPrint(browser, fixture, artifacts) {
  const { context, page } = await login(browser, fixture, true);
  try {
    await bulkBrowser(page, fixture);
    await deliveryBrowser(page, fixture);
    await revealSection(page, 'activeSkus');
    const panel = page.locator('#activeSkusPanel');
    await panel.locator('[data-file]').setInputFiles({ name: 'fixture-metrc.xlsx', mimeType: xlsx,
      buffer: workbook([headers, ...packages]) });
    const previewStarted = performance.now();
    await panel.getByRole('button', { name: 'Preview import' }).click();
    await panel.getByText('Import preview', { exact: true }).waitFor();
    console.log('Workbook preview displayed in', Math.round(performance.now() - previewStarted), 'ms');
    assert.equal(rows(fixture.primary, 'metrc_packages').length, 0);
    await panel.getByRole('button', { name: 'Confirm import' }).click();
    await panel.locator('[data-cards]').getByText('FIX-PARENT', { exact: true }).waitFor();
    assert.equal(rows(fixture.primary, 'metrc_packages').length, 2);
    assert.equal(rows(fixture.primary, 'package_imports').length, 1);
    await panel.locator('[data-admin-panel] > summary').click();
    await panel.locator('[data-admin-search]').fill('FIX-CHILD');
    await panel.locator('[data-filter-class]').selectOption('SPLIT');
    await panel.locator('[data-filter-status]').selectOption('inactive');
    await panel.locator('[data-history="FIX-CHILD"]').click();
    await panel.locator('[data-history-output="FIX-CHILD"]').getByText(/FIX-PARENT/).first().waitFor();
    await panel.locator('[data-classify="FIX-CHILD"]').selectOption('IGNORED');
    await panel.locator('[data-save-class="FIX-CHILD"]').click();
    await panel.locator('[data-filter-class]').selectOption('IGNORED');
    await panel.locator('[data-admin-rows] strong').getByText('IGNORED', { exact: true }).waitFor();
    await panel.locator('[data-filter-import]').selectOption('1');
    await panel.locator('[data-status]').getByText(/Showing historical package snapshots/).waitFor();
    const print = page.waitForEvent('popup');
    await panel.getByRole('button', { name: 'Print current packages' }).click();
    const printed = await printOutput(await print, artifacts, 'current-packages',
      ['Current Packages', 'FIX-PARENT', '600 ea', 'Fixture Room', '2027-10-10'], true);
    assert.ok(!printed.includes('FIX-CHILD'));

    await revealSection(page, 'calendar');
    await page.locator('#adminCalendar').getByText('Sample Production Batch', { exact: false }).first().waitFor();
    await page.evaluate(() => { window.print = () => {}; });
    await page.getByRole('button', { name: 'Print View' }).click();
    const calendarPrint = await printOutput(page, artifacts, 'production-calendar',
      ['Sample Production Batch', '500 units', 'Daytime Focus Micro', 'Pump - 250 units']);
    assert.ok(!calendarPrint.includes('Connected Apps'));
    assert.equal(await page.locator('body').evaluate(el => el.classList.contains('printing-admin-calendar')), false);

    const overview = page.locator('#operationsOverviewPanel');
    await revealSection(page, 'overview');
    await overview.getByRole('button', { name: 'Inventory intake' }).click();
    const intake = page.locator('#adminManualReceivedWindow');
    for (const [field, value] of Object.entries({
      date_ordered: day, expected_delivery_date: day, item_name: 'Fixture received carton',
      package_qty: '4', units_per_package: '12', item_supplier: 'Fixture Warehouse', department: 'Fixture Ops',
      date: day, time: '09:30', notes: 'Fixture intake note'
    })) await intake.locator('#admin_manual_received_' + field).fill(value);
    await intake.locator('#admin_manual_received_location').selectOption({ label: 'Production Storage' });
    await intake.getByRole('button', { name: 'Add Received Item', exact: true }).click();
    await intake.waitFor({ state: 'hidden' });
    const [received] = rows(fixture.primary, 'ordered_items');
    assert.equal(received.package_qty * received.units_per_package, 48);
    await json(await context.request.post('/storage-items/delivery/' + received.id + '/inventory', {
      data: { quantity: 3, units_per_package: 12 }
    }));
    assert.equal(rows(fixture.primary, 'ordered_items')[0].package_qty, 4);
    await revealSection(page, 'storage');
    await page.locator('#storageCards').getByText('Fixture received carton', { exact: false }).first().waitFor();
    const roomPrint = page.waitForEvent('popup');
    await page.getByRole('button', { name: 'Print room inventory' }).click();
    await printOutput(await roomPrint, artifacts, 'room-inventory',
      ['Production Storage', 'Fixture received carton', '3 packages · 12 items/package', day, 'Fixture intake note'], true);

    await revealSection(page, 'daily');
    await page.locator('#dailyReportGrid .daily-report-card.batches').waitFor();
    await printOutput(page, artifacts, 'todays-production-browser-print', ['Today’s Production', 'Hijnx: Sample', 'Production Batch'], false);

    const db = new DatabaseSync(fixture.primary, { timeout: 5000 });
    try {
      const item = db.prepare("SELECT id FROM items WHERE name='Daytime Focus Micro Pump'").get();
      const task = db.prepare("SELECT id FROM tasks WHERE name LIKE 'Counting%' ORDER BY id LIMIT 1").get();
      db.prepare('INSERT INTO time_logs(item_id, task_id, employee, work_date, start_time, end_time, duration_seconds, quantity) VALUES (?,?,?,?,?,?,?,?)')
        .run(item.id, task.id, 'Fixture timer employee', day, day + 'T12:00:00Z', day + 'T12:02:00Z', 120, 60);
    } finally { db.close(); }
    await revealSection(page, 'entries');
    await page.getByRole('button', { name: 'Task Avg Report' }).click();
    await page.locator('#itemTaskRateReport').getByText('Daytime Focus Micro Pump', { exact: true }).first().waitFor();
    await page.locator('#itemTaskRateReport').getByRole('button', { name: /Print/ }).click();
    await printOutput(page, artifacts, 'historical-task-rates', ['Daytime Focus Micro Pump', 'Counting', '2 sec/unit', '1,800 units/hr'], false);
    const exportStarted = performance.now();
    const csv = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export CSV', exact: true }).click();
    const csvPath = path.join(artifacts, 'historical-timing.csv');
    await (await csv).saveAs(csvPath);
    assert.match(await readFile(csvPath, 'utf8'), /Fixture timer employee,Daytime Focus Micro Pump,,Counting \(5's\),60,120,2,/);
    console.log('Timing CSV saved in', Math.round(performance.now() - exportStarted), 'ms');
    console.log('Package workbook preview/confirm, inherited lineage, current and historical filters, intake and print artifacts passed');
  } finally { await context.close(); }
}

async function persisted(browser, fixture) {
  const { context, page } = await login(browser, fixture, false, true);
  try {
    assert.equal((await context.request.get('/current-packages/admin')).status(), 403);
    assert.equal((await context.request.post('/current-packages/confirm', { data: { token: 'invalid-fixture' } })).status(), 403);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await revealSection(page, 'activeSkus');
    await page.locator('[data-cards]').getByText('FIX-PARENT', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-file]').count(), 0);
    assert.equal(rows(fixture.primary, 'package_history').length, 3);
    assert.equal(rows(fixture.primary, 'storage_delivery_quantities')[0].quantity, 3);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await revealSection(page, 'bulkInventory');
    const panel = page.locator('#bulkInventoryPanel');
    await panel.getByRole('button', { name: 'Inventory Search', exact: true }).tap();
    await panel.getByRole('button', { name: 'Inventory item: All Items' }).tap();
    await panel.getByRole('button', { name: 'Fixture Bulk Flour', exact: true }).tap();
    const cards = panel.locator('[data-bulk-instance]');
    await cards.filter({ hasText: 'Open carton' }).waitFor();
    const sealed = cards.filter({ hasText: 'Keep sealed' });
    await sealed.locator('summary').tap();
    await sealed.getByRole('button', { name: 'Edit Notes', exact: true }).tap();
    const dialog = panel.getByRole('dialog');
    await dialog.getByLabel('Notes', { exact: true }).fill('Updated from touch fixture');
    await dialog.getByRole('button', { name: 'Save', exact: true }).tap();
    await cards.filter({ hasText: 'Updated from touch fixture' }).waitFor();
  } finally { await context.close(); }
}

(async () => {
  const baseline = process.env.STAGE6_BASELINE_DIR;
  assert.ok(baseline, 'Provide the approved baseline archive in STAGE6_BASELINE_DIR.');
  const scratch = await mkdtemp(path.join(tmpdir(), 'stage6b-ops-'));
  const artifacts = process.env.STAGE6B_ARTIFACTS || await mkdtemp(path.join(tmpdir(), 'stage6b-prints-'));
  await mkdir(artifacts, { recursive: true });
  let fixture;
  let browser;
  try {
    assert.deepEqual(await invoiceParity(repo, path.join(scratch, 'candidate.sqlite')),
      await invoiceParity(baseline, path.join(scratch, 'baseline.sqlite')));
    console.log('Baseline invoice parity passed (4 rows, duplicates still create distinct IDs, matching, corrections and restart)');
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
    fixture = await startFixture(scratch, 'IL', 'primary');
    await packagesAndPrint(browser, fixture, artifacts);
    await baselinePrint(browser, baseline, path.join(scratch, 'baseline-print.sqlite'), rows(fixture.primary, 'schedule_days'), artifacts);
    await stop(fixture);
    fixture = await startFixture(scratch, 'IL', 'primary', { restart: true });
    await persisted(browser, fixture);
    console.log('Package history and received quantity persisted after restart. Employee permissions passed.');
    console.log('Artifacts:', artifacts);
  } finally {
    if (fixture) await stop(fixture);
    if (browser) await browser.close();
    await rm(scratch, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
