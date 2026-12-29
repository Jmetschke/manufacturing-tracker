const { date, fail } = require('./production-requirement-config');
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
function vaultRule(value) {
  if (value === null) return null;
  const {mode,hours}=value || {};
  if (!['all','half','custom'].includes(mode) || (mode==='custom' &&
    (!Number.isFinite(hours)||hours<=0||hours>24||!Number.isInteger(hours*4)))) {
    throw fail('Choose full shift, half shift or custom Vault hours in 15-minute increments.');
  }
  return {mode,...(mode==='custom'?{hours}:{})};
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
  if (Object.hasOwn(data||{},'vault')) out.vault=vaultRule(data.vault);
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
  if (data.halfDayAbsence != null) {
    if (!["first","second"].includes(data.halfDayAbsence)) throw fail("Choose the available half of the working day.");
    result.halfDayAbsence = data.halfDayAbsence;
  }
  if (data.calendarAdjustment && ['absent','half','corrected','restore','vault'].includes(data.calendarAdjustment.action)) {
    result.calendarAdjustment={action:data.calendarAdjustment.action,role:'administrator',
      reviewer:String(data.calendarAdjustment.reviewer||'').slice(0,200),reason:String(data.calendarAdjustment.reason||'').slice(0,1000)};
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

const eastern=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function instant(day,time,location) {
  const value = Date.parse(day) + minute(time) * 60000;
  const wanted = new Date(value).toISOString().slice(0,16).replace('T',' ');
  const formatter=location==='NY'?eastern:local;
  const hits = (location==='NY'?[4,5]:[5,6]).map(offset=>value + offset * HOUR).filter(ts=>formatter.format(new Date(ts)).replace(',','') === wanted);
  if (!hits.length) throw fail('An interval uses a nonexistent facility-local time on ' + day + '.');
  return Math.min(...hits);
}

function evaluate(day, sources, configured, location, window, skipDurationBreak=false) {
  const dayStart=instant(day,'00:00',location), dayEnd=instant(day,'24:00',location);
  const start=window?Math.max(dayStart,window[0]):dayStart,end=window?Math.min(dayEnd,window[1]):dayEnd;
  const hours = { gross:0, breaks:0, commitments:0, absences:0, net:0 };
  const warnings = new Set();
  const events = new Map();
  let durationBreak = 0;
  for (const source of sources) {
    const { breakMinutes, vault, ...intervals } = source.intervals;
    if (breakMinutes && !skipDurationBreak) {
      try {
        const shifts = intervals.shifts.map(shift => [instant(source.day, shift.start,location), instant(source.day, shift.end,location)]);
        if (shifts.some(([left, right]) => left < end && right > start)) {
          if (shifts.some(([left, right]) => left < dayStart || right > dayEnd)) {
            warnings.add('An overnight shift needs timed breaks to determine the deduction on each date.');
          } else durationBreak += breakMinutes / 60;
        }
      } catch (error) { warnings.add(error.message); }
    }
    for (const [kind,values] of Object.entries(intervals)) {
      for (const value of values) {
        try {
          const left = Math.max(start,instant(source.day,value.start,location));
          const right = Math.min(end,instant(source.day,value.end,location));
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
    } else if (!window && durationBreak > hours.net + 1e-9) {
      warnings.add('The break duration exceeds scheduled shift time.');
    } else {
      hours.breaks = Math.min(durationBreak,hours.net);
      hours.net = Math.max(0, hours.net - hours.breaks);
    }
  }
  if (!configured) warnings.add('Employee schedule not configured.');
  return { ...hours, net:configured && !warnings.size ? hours.net : null, configured, warnings:[...warnings] };
}

function sourcesFor(day, schedule, exceptions, facility=null, location) {
  const prior = addDay(day,-1);
  const planned = value => schedule(value)?.[weekday(value)];
  const override = value => exceptions(value);
  const current = override(day);
  const ruleFor=value=>{
    const extra=override(value);
    return Object.hasOwn(extra||{},'vault')?extra.vault:planned(value)?.vault;
  };
  const sources = [];
  for (const value of [prior,day]) {
    const regular = planned(value), extra = override(value);
    if (regular && extra?.mode !== 'replace') sources.push({day:value,intervals:regular});
    if (extra && ['adjust','replace'].includes(extra.mode)) {
      const {mode,employeeAbsent,absenceReason,driving,halfDayAbsence,calendarAdjustment,vault,...intervals} = extra;
      sources.push({day:value,intervals});
    }
  }
  const configured = Boolean(planned(day) || ['off','replace'].includes(current?.mode) ||
    (current?.mode === 'adjust' && current.shifts.length));
  const working=sources.map(source=>({...source,intervals:{...source.intervals,absences:[],commitments:[]}}));
  const normal=evaluate(day,working,configured,location);
  let window=null;
  if(facility?.mode==='closed')return {...normal,gross:0,breaks:0,commitments:0,absences:0,net:0,configured:true,warnings:[],
    scheduledWorking:0,scheduledBreaks:0,shifts:[],drivingHours:0,vaultHours:0,otherUnavailableHours:0,vault:ruleFor(day),...(Object.hasOwn(current||{},'vault')?{vaultOverride:current.vault}:{}),employeeAbsent:current?.employeeAbsent||false,
    absenceReason:current?.absenceReason||'',driving:current?.driving,halfDayAbsence:current?.halfDayAbsence,calendarAdjustment:current?.calendarAdjustment,facility};
  if(facility?.mode==='fixed'||facility?.mode==='custom')window=[instant(day,facility.start,location),instant(day,facility.end,location)];
  if(facility?.mode==='half'&&normal.net!=null){
    const start=instant(day,'00:00',location);let low=start,high=instant(day,'24:00',location);
    // Keep the beginning of the shift, including timed breaks and split shifts.
    // Find the earliest whole-millisecond cutoff yielding half the net hours.
    while(low<high){const mid=Math.floor((low+high)/2);const amount=evaluate(day,working,configured,location,[start,mid]).net;
      if(amount>=normal.net/2)high=mid;else low=mid+1;}
    window=[start,low];
  }
  if(facility?.employeeEnds?.[facility.employeeId]){
    const end=instant(day,facility.employeeEnds[facility.employeeId],location);
    if(window)window=[window[0],end];
  }
  const scheduled=window?evaluate(day,working,configured,location,window):normal;
  let shiftIntervals=sources.flatMap(source=>(source.intervals.shifts || [])
    .filter(span=>source.day===day || minute(span.end)>1440).map(span=>({...span,anchor:source.day})));
  if(window){
    const formatter=location==='NY'?eastern:local;
    const time=value=>value===instant(day,'24:00',location)?'24:00':formatter.format(new Date(value)).slice(-5);
    shiftIntervals=shiftIntervals.flatMap(span=>{
      const left=Math.max(window[0],instant(span.anchor,span.start,location)),right=Math.min(window[1],instant(span.anchor,span.end,location));
      return left<right?[{anchor:day,start:time(left),end:time(right)}]:[];
    });
  }
  const roster={scheduledWorking:scheduled.net,scheduledBreaks:scheduled.net==null?null:scheduled.breaks,
    shifts:shiftIntervals,drivingHours:0,facility:facility||null,facilityRetainedUntil:window?new Date(window[1]).toISOString():null};
  // Floating Vault durations are deducted once, from the capacity that remains
  // after breaks, absence, commitments, driving and facility restrictions.
  // Recurring overnight shifts retain their designation on both calendar dates.
  function finish(available) {
    const explicit=Object.hasOwn(current||{},'vault');
    const amount=(rule,total)=>rule.mode==='all'?total:rule.mode==='half'?total/2:Math.min(rule.hours,total);
    let requested=0, designation=explicit?current.vault:null;
    if(explicit && current.vault) requested=scheduled.net==null?null:amount(current.vault,scheduled.net);
    else if(!explicit) for(const anchor of [prior,day]) {
      // A date exception designates that calendar date only. The recurring
      // designation follows overnight work into the next calendar date.
      const rule=planned(anchor)?.vault, group=working.filter(source=>source.day===anchor);
      if(!rule||!group.some(source=>source.intervals.shifts?.length))continue;
      const portion=evaluate(day,group,true,location,window);
      if(!portion.gross)continue;
      designation=designation||rule;
      if(portion.net==null){requested=null;break;}
      if(rule.mode==='custom') {
        const first=evaluate(anchor,group,true,location),next=evaluate(addDay(anchor,1),group,true,location);
        if(first.net==null||next.net==null){requested=null;break;}
        const whole=first.net+next.net;
        const part=anchor===day?first.net:next.net;
        requested+=Math.min(portion.net,whole?amount(rule,whole)*part/whole:0);
      }else requested+=amount(rule,portion.net);
    }
    const vaultHours=available.net===0?0:requested==null||available.net==null&&designation?null:Math.min(requested,available.net??0);
    const net=available.net==null||vaultHours==null?null:Math.max(0,available.net-vaultHours);
    return {...available,vault:designation,vaultHours,vaultRequestedHours:requested,net,
      otherUnavailableHours:net==null?null:Math.max(0,available.gross-net-vaultHours),
      ...(explicit?{vaultOverride:current.vault}:{})};
  }
  if (current?.employeeAbsent) {
    return finish({ ...scheduled, ...roster, commitments: 0, absences: scheduled.net,
      employeeAbsent: true, absenceReason:current.absenceReason || '', ...(current.driving?{driving:current.driving}:{}), ...(current.calendarAdjustment?{calendarAdjustment:current.calendarAdjustment}:{}), net: 0 });
  }
  if (current?.mode === 'off') {
    sources.push({day,intervals:{absences:[{start:'00:00',end:'24:00'}]}});
  }
  let available=evaluate(day,sources,configured,location,window);
  if (current?.halfDayAbsence && scheduled.net != null && available.net != null) {
    const start=window?.[0]??instant(day,'00:00',location);
    const end=window?.[1]??instant(day,'24:00',location);
    let low=start,high=end;
    while(low<high){
      const mid=Math.floor((low+high)/2);
      if(evaluate(day,working,configured,location,[start,mid]).net>=scheduled.net/2)high=mid;
      else low=mid+1;
    }
    const second=current.halfDayAbsence==='second';
    const retained=evaluate(day,sources,configured,location,second?[low,end]:[start,low],second);
    available={...available,absences:retained.net==null?null:available.absences+Math.max(0,available.net-retained.net),net:retained.net,warnings:retained.warnings};
  }
  if(current?.halfDayAbsence) roster.halfDayAbsence=current.halfDayAbsence;
  if(current?.calendarAdjustment) roster.calendarAdjustment=current.calendarAdjustment;
  if (!current?.driving || current.mode==='off') return finish({...available,...roster});
  const rule=current.driving;
  const driving=scheduled.net==null?null:rule.mode==='all'?scheduled.net:rule.mode==='half'?scheduled.net/2:facility?Math.min(rule.hours,scheduled.net):rule.hours;
  const base={...available,...roster,driving:rule,drivingHours:driving};
  if(driving==null) return finish({...base,net:null, warnings:[...base.warnings,'Scheduled working hours need review before deducting driving.']});
  if(driving>scheduled.net+1e-9) return finish({...base,drivingHours:null,net:null,
    warnings:[...base.warnings,'Driving duration exceeds scheduled working hours.']});
  if(rule.mode==='all') return finish({...base,drivingHours:available.net,net:configured?0:null});
  if(current?.halfDayAbsence && available.net!=null) return finish({...base,drivingHours:Math.min(driving,available.net),net:Math.max(0,available.net-driving)});
  if(driving&&(available.absences||available.commitments||available.net==null)) return finish({...base,drivingHours:null,net:null,
    warnings:[...base.warnings,'Driving may overlap other unavailable time. Available labor needs review.']});
  return finish({...base,net:Math.max(0,available.net-driving)});
}

function daysBetween(rawFrom,rawTo,max=42) {
  const from = date(rawFrom,false), to = date(rawTo,false);
  const count = (Date.parse(to)-Date.parse(from))/DAY + 1;
  if (count < 1 || count > max) throw fail('Choose a supported date range.');
  return Array.from({length:count},(_,index)=>addDay(from,index));
}
module.exports = { addDay, weekday, weekly, exception, sourcesFor, daysBetween, instant };
