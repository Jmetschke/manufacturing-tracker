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
  if (data?.breakMinutes != null) {
    const value = data.breakMinutes;
    if (!Number.isSafeInteger(value) || value < 0 || value > 240 || value % 10 || (value && out.breaks.length)) {
      throw fail('Choose a break duration in ten-minute increments or use timed breaks.');
    }
    if (value && !out.shifts.length) throw fail('Add a working shift before choosing a break.');
    out.breakMinutes = value;
  }
  return out;
}
function weekly(data) {
  if (!Array.isArray(data) || data.length !== 7) throw fail('Enter all seven weekdays. Empty days are explicitly off.');
  return data.map(cleanDay);
}
function exception(data) {
  if (!['adjust','replace','off','inherit'].includes(data?.mode)) throw fail('Choose an exception type.');
  const result = { mode:data.mode,...cleanDay(data) };
  if (data.employeeAbsent === true) {
    result.employeeAbsent = true;
    result.absenceReason = typeof data.absenceReason === 'string' ? data.absenceReason.trim().slice(0, 500) : '';
  }
  if (data.driving) {
    const {mode,hours}=data.driving;
    if (!['all','half','custom'].includes(mode) || (mode==='custom' &&
        (!Number.isFinite(hours)||hours<=0||hours>24||!Number.isInteger(hours*4)))) {
      throw fail('Choose all day, half day or a driving duration in 15-minute increments.');
    }
    result.driving={mode,...(mode==='custom'?{hours}:{})};
  }
  return result;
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
  let durationBreak = 0;
  for (const source of sources) {
    const { breakMinutes, ...intervals } = source.intervals;
    if (breakMinutes) {
      try {
        const shifts = intervals.shifts.map(shift => [instant(source.day, shift.start), instant(source.day, shift.end)]);
        if (shifts.some(([left, right]) => left < end && right > start)) {
          if (shifts.some(([left, right]) => left < start || right > end)) {
            warnings.add('An overnight shift needs timed breaks to determine the deduction on each date.');
          } else durationBreak += breakMinutes / 60;
        }
      } catch (error) { warnings.add(error.message); }
    }
    for (const [kind,values] of Object.entries(intervals)) {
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
  if (durationBreak) {
    if (hours.breaks || hours.commitments || hours.absences) {
      warnings.add('Use timed breaks to determine overlap with other unavailable time.');
    } else if (durationBreak > hours.net + 1e-9) {
      warnings.add('The break duration exceeds scheduled shift time.');
    } else {
      hours.breaks = durationBreak;
      hours.net = Math.max(0, hours.net - durationBreak);
    }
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
      const {mode,employeeAbsent,absenceReason,driving,...intervals} = extra;
      sources.push({day:value,intervals});
    }
  }
  const configured = Boolean(planned(day) || ['off','replace'].includes(current?.mode) ||
    (current?.mode === 'adjust' && current.shifts.length));
  const scheduled=evaluate(day,sources.map(source=>({...source,
    intervals:{...source.intervals,absences:[],commitments:[]}})),configured);
  const shiftIntervals=sources.flatMap(source=>(source.intervals.shifts || [])
    .filter(span=>source.day===day || minute(span.end)>1440).map(span=>({...span,anchor:source.day})));
  const roster={scheduledWorking:scheduled.net,scheduledBreaks:scheduled.net==null?null:scheduled.breaks,
    shifts:shiftIntervals,drivingHours:0};
  if (current?.employeeAbsent) {
    return { ...scheduled, ...roster, commitments: 0, absences: scheduled.net,
      employeeAbsent: true, absenceReason:current.absenceReason || '', net: configured ? 0 : null };
  }
  if (current?.mode === 'off') {
    sources.push({day,intervals:{absences:[{start:'00:00',end:'24:00'}]}});
  }
  const available=evaluate(day,sources,configured);
  if (!current?.driving || current.mode==='off') return {...available,...roster};
  const rule=current.driving;
  const driving=scheduled.net==null?null:rule.mode==='all'?scheduled.net:rule.mode==='half'?scheduled.net/2:rule.hours;
  const base={...available,...roster,driving:rule,drivingHours:driving};
  if(driving==null) return {...base,net:null, warnings:[...base.warnings,'Scheduled working hours need review before deducting driving.']};
  if(driving>scheduled.net+1e-9) return {...base,drivingHours:null,net:null,
    warnings:[...base.warnings,'Driving duration exceeds scheduled working hours.']};
  if(rule.mode==='all') return {...base,drivingHours:available.net,net:configured?0:null};
  if(driving&&(available.absences||available.commitments||available.net==null)) return {...base,drivingHours:null,net:null,
    warnings:[...base.warnings,'Driving may overlap other unavailable time. Available labor needs review.']};
  return {...base,net:Math.max(0,available.net-driving)};
}

function daysBetween(rawFrom,rawTo,max=42) {
  const from = date(rawFrom,false), to = date(rawTo,false);
  const count = (Date.parse(to)-Date.parse(from))/DAY + 1;
  if (count < 1 || count > max) throw fail('Choose a supported date range.');
  return Array.from({length:count},(_,index)=>addDay(from,index));
}
module.exports = { addDay, weekday, weekly, exception, sourcesFor, daysBetween, instant };
