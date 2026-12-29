const {centralDay}=require('./production-labor');

module.exports=function dailyLaborOverview({capacity,outstanding,labor,location,clock=()=>new Date()}) {
  return async function read() {
    const date=location==='NY'?new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(clock()):centralDay(clock());
    const [dashboard,scheduled,activity,production]=await Promise.all([
      capacity.dashboard(date,date),outstanding.schedule(date),labor.operationsActivity(date),outstanding.operationsSummary(date)
    ]);
    const day=dashboard.days[0];
    const centralized=outstanding.workload?await outstanding.workload({from:date,to:date},dashboard):null;
    const remainingDay=centralized?.days[0];
    const credited=new Set(day.creditedAllocations);
    const byRequirement=new Map();
    for(const row of scheduled) {
      if(!credited.has(row.id)) continue;
      const key=row.batchId+':'+row.requirementId;
      if(byRequirement.has(key)) {
        byRequirement.get(key).hours+=row.hours;
        continue;
      }
      byRequirement.set(key,{batchId:row.batchId,product:row.product,cookDate:row.cookDate,
        batchNumber:row.batchNumber,quantity:row.quantity,phase:row.phase,work:row.requirement,hours:row.hours,
        incomplete:Boolean(row.warning||row.planning?.pending),
        confirmed:row.planning?.confirmed?{count:row.planning.confirmed.count,total:row.planning.confirmed.eligibleCount}:null,
        remainingSeconds:row.status==='completed'?0:row.sharedWithOtherDates||row.warning?null:row.planning?.remainingSeconds??null});
    }
    const work=[...byRequirement.values()].map(row=>({...row,
      remainingSeconds:row.remainingSeconds==null?null:Math.min(row.hours*3600,row.remainingSeconds)}));
    for(const row of day.creditedLegacy || []) work.push({product:row.name,hours:row.hours,batchId:row.batchId,
      incomplete:row.unresolved,remainingSeconds:null});
    const represented=new Set(work.map(row=>row.batchId).filter(Boolean));
    const cooks=production.cooks.map(row=>({id:row.id,product:row.name,batchNumber:row.number,quantity:row.quantity,
      forecast:row.forecast,hasAllocatedWork:represented.has(row.id),
      confirmed:row.confirmed?{count:row.confirmed.count,total:row.confirmed.eligibleCount}:null}));
    const remainingSeconds=day.demandComplete&&work.every(row=>row.remainingSeconds!=null)
      ?work.reduce((sum,row)=>sum+row.remainingSeconds,0):null;
    return {date,location,facility:day.facility??null,facilityWarnings:day.warnings?.filter(message=>message.includes('facility'))||[],neededHours:day.scheduled,scheduledHours:day.gross,absenceHours:day.absences,
      drivingHours:day.driving,breakHours:day.breaks,commitmentHours:day.commitments,vaultHours:day.vault,otherUnavailableHours:day.otherUnavailable,availableHours:day.available,
      demandComplete:day.demandComplete,availabilityComplete:day.availabilityComplete,
      comparison:{complete:day.capacity.complete,shortage:day.capacity.shortage,unused:day.capacity.unused},
      actualFinalizedHours:activity.finalizedMs/3600000,remainingHours:remainingDay?remainingDay.unknown||remainingDay.otherHours>0?null:remainingDay.required:remainingSeconds==null?null:remainingSeconds/3600,
      outstanding:remainingDay?{required:remainingDay.required,unknown:remainingDay.unknown,shortage:remainingDay.capacity.shortage}:null,
      remainingAvailableHours:null,scheduledCookCount:production.scheduledCount,cooks,work};
  };
};
