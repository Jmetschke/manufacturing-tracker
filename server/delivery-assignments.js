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

function parseDeliveryAssignments(rows, now = new Date()) {
  const parts = Object.fromEntries(dateFormat.formatToParts(now).map(({ type, value }) => [type, value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  const tomorrow = new Date(Date.parse(today) + DAY_MS).toISOString().slice(0, 10);
  const groups = new Map();
  let missingDriver = 0;
  let conflictingDetails = 0;
  for (const row of rows) {
    const date = isoDate(row[15]);
    if (date !== today && date !== tomorrow) continue;
    const name = cellText(row[0]);
    if (!name) continue;
    const driver = cellText(row[18]).replace(/\s+/g, ' ');
    if (!driver) {
      missingDriver++;
      continue;
    }
    const key = `${date}:${driver.toLowerCase()}`;
    const departureTime = deliveryTime(row[16]);
    const van = cellText(row[19]);
    const assignment = groups.get(key) ?? { date, driver, departureTime: '', van: '', stops: [] };
    if ((assignment.departureTime && departureTime && assignment.departureTime !== departureTime) ||
        (assignment.van && van && assignment.van.toLowerCase() !== van.toLowerCase())) conflictingDetails++;
    assignment.departureTime ||= departureTime;
    assignment.van ||= van;
    assignment.stops.push({ name, time: deliveryTime(row[17]) });
    groups.set(key, assignment);
  }
  const assignments = [...groups.values()].sort((a, b) => a.date.localeCompare(b.date));
  return { today, tomorrow, assignments, missingDriver, conflictingDetails };
}

module.exports = { SHEET, parseDeliveryAssignments };
