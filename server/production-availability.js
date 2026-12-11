const { date, fail } = require('./production-requirement-config');
const { centralMidnight } = require('./production-labor');
const DAY = 86400000, HOUR = 3600000;
const local = new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const addDay = (day,n) => new Date(Date.parse(day) + n * DAY).toISOString().slice(0,10);
const weekday = day => new Date(day).getUTCDay();

function minute(time) {
  if (typeof time !== 'string' || !/^(?:[0-3]\d|4[0-7]):[0-5]\d$/.test(time)) throw fail('Use HH:MM, with 24:00 through 47:59 for next-day times.');
  const [h,m] = time.split(':').map(Number);
  return h * 60 + m;
}
function interval(value,kind) {
  const start = minute(value?.start), end = minute(value?.end);
  if (start >= end || (kind === 'shifts' && start >= 1440) || end - start > 1440) throw fail('A shift must start on its work date. Every interval must end later and span at most 24 hours.');
  return {start:value.start,end:value.end};
}
function cleanDay(data) {
  const out = {};
  for (const kind of ['shifts','breaks','commitments','absences']) {
    const values = data?.[kind] ?? [];
    if (!Array.isArray(values) || values.length > 20) throw fail('Enter up to 20 intervals of each kind.');
    out[kind] = values.map(value=>interval(value,kind));
  }
  return out;
}
function weekly(data) {
  if (!Array.isArray(data) || data.length !== 7) throw fail('Enter all seven weekdays. Empty days are explicitly off.');
  return data.map(cleanDay);
}
function exception(data) {
  if (!['adjust','replace','off','inherit'].includes(data?.mode)) throw fail('Choose an exception type.');
  return { mode:data.mode,...cleanDay(data) };
}

function instant(day,time) {
  const value = Date.parse(day) + minute(time) * 60000;
  const wanted = new Date(value).toISOString().slice(0,16).replace('T',' ');
  const hits = [5,6].map(offset=>value + offset * HOUR).filter(ts=>local.format(new Date(ts)).replace(',','') === wanted);
  if (!hits.length) throw fail('An interval uses a nonexistent Central Time on ' + day + '.');
  return Math.min(...hits);
}

function evaluate(day, sources, configured) {
  const start = Date.parse(centralMidnight(day)), end = Date.parse(centralMidnight(addDay(day,1)));
  const hours = { gross:0, breaks:0, commitments:0, absences:0, net:0 };
  const warnings = new Set();
  const events = new Map();
  for (const source of sources) for (const [kind,values] of Object.entries(source.intervals)) {
    for (const value of values) {
      try {
        const left = Math.max(start,instant(source.day,value.start));
        const right = Math.min(end,instant(source.day,value.end));
        if (left >= right) continue;
        for (const [ts,delta] of [[left,1],[right,-1]]) {
          if (!events.has(ts)) events.set(ts,[]);
          events.get(ts).push([kind,delta]);
        }
      } catch (error) { warnings.add(error.message); }
    }
  }
  let last = start;
  const active = {shifts:0, breaks:0, commitments:0, absences:0};
  for (const [ts,changes] of [...events].sort((a,b)=>a[0]-b[0])) {
    const span = (ts-last) / HOUR;
    if (active.shifts > 1 && span) warnings.add('Overlapping scheduled shifts.');
    if (active.shifts) {
      hours.gross += span;
      if (active.absences) hours.absences += span;
      else if (active.breaks) hours.breaks += span;
      else if (active.commitments) hours.commitments += span;
      else hours.net += span;
    }
    for (const [kind,delta] of changes) active[kind] += delta;
    last = ts;
  }
  if (!configured) warnings.add('Employee schedule not configured.');
  return { ...hours, net:configured && !warnings.size ? hours.net : null, configured, warnings:[...warnings] };
}

function sourcesFor(day, schedule, exceptions) {
  const prior = addDay(day,-1);
  const planned = value => schedule(value)?.[weekday(value)];
  const override = value => exceptions(value);
  const current = override(day);
  const sources = [];
  for (const value of [prior,day]) {
    const regular = planned(value), extra = override(value);
    if (regular && extra?.mode !== 'replace') sources.push({day:value,intervals:regular});
    if (extra && ['adjust','replace'].includes(extra.mode)) {
      const {mode,...intervals} = extra;
      sources.push({day:value,intervals});
    }
  }
  if (current?.mode === 'off') {
    sources.push({day,intervals:{absences:[{start:'00:00',end:'24:00'}]}});
  }
  return evaluate(day,sources,Boolean(planned(day) || ['off','replace'].includes(current?.mode) ||
    (current?.mode === 'adjust' && current.shifts.length)));
}

function daysBetween(rawFrom,rawTo,max=42) {
  const from = date(rawFrom,false), to = date(rawTo,false);
  const count = (Date.parse(to)-Date.parse(from))/DAY + 1;
  if (count < 1 || count > max) throw fail('Choose a supported date range.');
  return Array.from({length:count},(_,index)=>addDay(from,index));
}
module.exports = { addDay, weekday, weekly, exception, sourcesFor, daysBetween, instant };
