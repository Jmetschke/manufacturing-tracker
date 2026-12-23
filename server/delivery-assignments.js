const SHEET = 'ORDERS TO DELIVER';
const DAY_MS = 86_400_000;
const EXCEL_EPOCH = Date.UTC(1899, 11, 30);
const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit'
});
const cellText = value => String(value ?? '').trim();

function isoDate(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 61 || value > 2_958_465) return '';
    value = new Date(EXCEL_EPOCH + Math.floor(value) * DAY_MS);
  }
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : '';
  const text = cellText(value);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  const iso = us ? `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}` : text;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '';
  const date = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : '';
}

function deliveryTime(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(11, 16) : '';
  if (Number.isFinite(value) && value >= 0 && value < 1) {
    const minutes = Math.min(1439, Math.round(value * 1440));
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  }
  const match = /^(\d{1,2})(?::(\d{2})(?::\d{2})?)?\s*(AM|PM)?$/i.exec(cellText(value));
  if (!match) return '';
  const [, hours, minutes = '00', period] = match;
  let hour = Number(hours);
  if (Number(minutes) > 59 || (period ? hour < 1 || hour > 12 : hour > 23)) return '';
  if (period) hour = hour % 12 + (period.toUpperCase() === 'PM' ? 12 : 0);
  return `${String(hour).padStart(2, '0')}:${minutes}`;
}

function centralDates(now = new Date()) {
  const parts = Object.fromEntries(dateFormat.formatToParts(now).map(({ type, value }) => [type, value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  const tomorrow = new Date(Date.parse(today) + DAY_MS).toISOString().slice(0, 10);
  return { today, tomorrow };
}

const DELIVERY_HEADERS = ['STORE', 'DELIVERY DATE', 'PICK-UP TIME', 'DELIVERY TIME', 'DRIVERS', 'VAN'];

function deliveryHeader(rows) {
  let closest = { columns: new Map(), duplicates: new Set(), rowIndex: -1 };
  let identified;
  for (const [rowIndex, row] of rows.entries()) {
    const columns = new Map();
    const duplicates = new Set();
    row.forEach((value, index) => {
      let header = cellText(value).replace(/\s+/g, ' ').toUpperCase();
      if (header === 'DRIVER') header = 'DRIVERS';
      if (!DELIVERY_HEADERS.includes(header)) return;
      if (columns.has(header)) duplicates.add(header);
      else columns.set(header, index);
    });
    const candidate = { columns, duplicates, rowIndex };
    if (columns.size > closest.columns.size) closest = candidate;
    if (columns.size !== DELIVERY_HEADERS.length) continue;
    if (duplicates.size) throw new Error('Ambiguous delivery headers: ' + [...duplicates].join(', ') + '.');
    if (identified && DELIVERY_HEADERS.some(header => identified.columns.get(header) !== columns.get(header))) {
      throw new Error('Multiple delivery header rows have different column mappings.');
    }
    identified ??= candidate;
  }
  if (identified) return identified;
  const missing = DELIVERY_HEADERS.filter(header => !closest.columns.has(header));
  const errors = [];
  if (missing.length) errors.push('Missing delivery headers: ' + missing.join(', '));
  if (closest.duplicates.size) errors.push('Ambiguous delivery headers: ' + [...closest.duplicates].join(', '));
  if (errors.length) throw new Error(errors.join('. ') + '.');
  return closest;
}

function parseDeliveryAssignments(rows, now = new Date()) {
  const { today, tomorrow } = centralDates(now);
  const { columns, rowIndex } = deliveryHeader(rows);
  const groups = new Map();
  let missingDriver = 0;
  let conflictingDetails = 0;
  for (const row of rows.slice(rowIndex + 1)) {
    const date = isoDate(row[columns.get('DELIVERY DATE')]);
    if (!date || date < today) continue;
    const name = cellText(row[columns.get('STORE')]);
    if (!name) continue;
    const driver = cellText(row[columns.get('DRIVERS')]).replace(/\s+/g, ' ');
    if (!driver) {
      missingDriver++;
      continue;
    }
    const key = `${date}:${driver.toLowerCase()}`;
    const departureTime = deliveryTime(row[columns.get('PICK-UP TIME')]);
    const van = cellText(row[columns.get('VAN')]);
    const assignment = groups.get(key) ?? { date, driver, departureTime: '', van: '', stops: [] };
    if ((assignment.departureTime && departureTime && assignment.departureTime !== departureTime) ||
        (assignment.van && van && assignment.van.toLowerCase() !== van.toLowerCase())) conflictingDetails++;
    assignment.departureTime ||= departureTime;
    assignment.van ||= van;
    assignment.stops.push({ name, time: deliveryTime(row[columns.get('DELIVERY TIME')]) });
    groups.set(key, assignment);
  }
  const assignments = [...groups.values()].sort((a, b) => a.date.localeCompare(b.date));
  return { today, tomorrow, assignments, missingDriver, conflictingDetails };
}

async function initialize(runSql) {
  await runSql(`CREATE TABLE IF NOT EXISTS delivery_assignments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    delivery_date TEXT NOT NULL,
    card TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1
  )`);
  await runSql('CREATE INDEX IF NOT EXISTS delivery_assignments_date ON delivery_assignments(delivery_date, id)');
}

function createService({ readWorkbook, runSql, allSql, withTransaction, cardsAdded, clock = () => new Date(), recordManual }) {
  const cardKey = ({ date, driver }) => JSON.stringify([date, cellText(driver).replace(/\s+/g, ' ').toLowerCase()]);
  function notifyAdded(cards) {
    if (!cardsAdded || !cards.length) return;
    Promise.resolve().then(() => cardsAdded(cards))
      .catch(error => console.warn('Could not create delivery assignment alerts:', error.message));
  }
  const readSchedule = async (tx, now = clock()) => ({
    ...centralDates(now),
    assignments: (await allSql('SELECT * FROM delivery_assignments ORDER BY delivery_date, id', [], tx))
      .map(({ id, delivery_date, revision, card }) => ({ ...JSON.parse(card), id, date: delivery_date, revision }))
  });

  async function parseWorkbook(buffer, now = clock()) {
    let rows;
    try {
      if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error();
      rows = await readWorkbook(buffer, { sheet: SHEET });
    } catch {
      throw Object.assign(new Error('Choose a delivery workbook with the ORDERS TO DELIVER sheet. Existing assignments were preserved.'), { status: 400 });
    }
    let parsed;
    try { parsed = parseDeliveryAssignments(rows, now); }
    catch (error) { throw Object.assign(new Error(error.message + ' Existing assignments were preserved.'), { status: 400 }); }
    if (!parsed.assignments.length) throw Object.assign(new Error('No valid deliveries for today or upcoming dates were found. Existing assignments were preserved.'), { status: 400 });
    return parsed;
  }
  async function replace(parsed, tx, now) {
    const { today, assignments, missingDriver, conflictingDetails } = parsed;
    const existing = await allSql('SELECT delivery_date, card FROM delivery_assignments WHERE delivery_date >= ?', [today], tx);
    const keys = new Set(existing.map(row => cardKey({ date: row.delivery_date, driver: JSON.parse(row.card).driver })));
    await runSql('DELETE FROM delivery_assignments WHERE delivery_date >= ?', [today], tx);
    for (const { date, ...card } of assignments) {
      await runSql('INSERT INTO delivery_assignments (delivery_date, card) VALUES (?, ?)', [date, JSON.stringify(card)], tx);
    }
    const schedule = await readSchedule(tx, now);
    const added = schedule.assignments.filter(card => card.date >= today && !keys.has(cardKey(card)));
    return { ...schedule, added, importedCount: assignments.length, missingDriver, conflictingDetails };
  }
  async function manualImport(buffer) {
    const now = clock();
    const parsed = await parseWorkbook(buffer, now);
    const { added, ...result } = await withTransaction(async tx => {
      const saved = await replace(parsed, tx, now);
      if (recordManual) await recordManual(tx, 'manual upload');
      return saved;
    });
    notifyAdded(added);
    return result;
  }
  return { readSchedule, parseWorkbook, replace, manualImport, notifyAdded };
}

function register(app, options) {
  const { raw, getSql, withTransaction, recordManual } = options;
  const service = options.service || createService(options);
  const { readSchedule, manualImport, notifyAdded } = service;
  app.get('/delivery-assignments', async (req, res) => {
    try { res.set('Cache-Control', 'no-store').json(await readSchedule()); }
    catch (error) { console.error('Delivery schedule load:', error.message); res.status(500).json({ message: 'Could not load the delivery schedule.' }); }
  });
  app.post('/delivery-assignments/import', raw, async (req, res) => {
    try { res.json(await manualImport(req.body)); }
    catch (error) {
      if (error.status === 400) return res.status(400).json({ message: error.message });
      console.error('Delivery schedule import:', error.message);
      res.status(500).json({ message: 'Could not save the delivery schedule. Try importing again.' });
    }
  });
  app.post('/delivery-assignments/card', async (req, res) => {
    const body = req.body || {};
    const date = isoDate(body.date);
    const driver = cellText(body.driver);
    if (!date || !driver || !Array.isArray(body.stops) || body.stops.length > 200 ||
        (body.id != null && (!Number.isSafeInteger(body.id) || !Number.isSafeInteger(body.revision)))) {
      return res.status(400).json({ message: 'Enter a valid date, driver, and delivery stops.' });
    }
    const card = {
      driver, van: cellText(body.van), departureTime: deliveryTime(body.departureTime),
      swag: body.swag === true, isNew: body.isNew === true,
      stops: body.stops.map(stop => ({ name: cellText(stop?.name), time: deliveryTime(stop?.time) }))
        .filter(stop => stop.name || stop.time)
    };
    try {
      const save = async tx => {
      const saved = body.id == null
        ? await getSql('INSERT INTO delivery_assignments (delivery_date, card) VALUES (?, ?) RETURNING id, revision', [date, JSON.stringify(card)], tx)
        : await getSql(`UPDATE delivery_assignments SET delivery_date = ?, card = ?, revision = revision + 1
          WHERE id = ? AND revision = ? RETURNING id, revision`, [date, JSON.stringify(card), body.id, body.revision], tx);
      if (saved && recordManual) await recordManual(tx, 'manual card edit');
      return saved;
      };
      const saved = recordManual ? await withTransaction(save) : await save();
      if (!saved) return res.status(409).json({ message: 'This card changed after you opened it. Reopen Delivery Assignments to see the latest schedule.' });
      const record = { ...card, ...saved, date };
      if (body.id == null) notifyAdded([record]);
      res.json(record);
    } catch (error) {
      console.error('Delivery card save:', error.message);
      res.status(500).json({ message: 'Could not save this delivery card.' });
    }
  });
}

module.exports = { SHEET, centralDates, parseDeliveryAssignments, initialize, createService, register };
