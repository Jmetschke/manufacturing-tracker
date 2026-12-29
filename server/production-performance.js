function aggregatePerformance(rows) {
  const groups=new Map();
  for(const row of rows) {
    const forecast=row.currentForecast;
    if(!row.finalizedComplete||!forecast||!row.itemId)continue;
    const key=JSON.stringify([row.itemId,forecast.profileVersionId,forecast.scope]);
    if(!groups.has(key))groups.set(key,{product:row.product,itemId:row.itemId,version:forecast.version,
      batchCount:0,forecastSeconds:0,actualSeconds:0,batches:[],quantity:JSON.parse(forecast.scope)[1],basis:JSON.parse(forecast.scope)[0]});
    const group=groups.get(key);
    group.batchCount++;
    group.forecastSeconds+=forecast.seconds;
    group.actualSeconds+=row.expected.actualSeconds;
    group.batches.push({id:row.batchId,date:row.schedule?.cookDate ?? null,forecastSeconds:forecast.seconds,
      actualSeconds:row.expected.actualSeconds,confirmedAt:row.confirmed?.completedAt ?? null});
  }
  return [...groups.values()].map(row=>{
    const varianceSeconds=row.actualSeconds-row.forecastSeconds;
    return {...row,varianceSeconds,fraction:row.forecastSeconds>0?varianceSeconds/row.forecastSeconds:null,
      limitedSample:row.batchCount<3};
  });
}

function performanceTotals(rows) {
  const completed=rows.filter(row=>row.classification==='completed');
  const eligible=completed.filter(row=>row.finalizedComplete);
  const forecastSeconds=eligible.length?eligible.reduce((sum,row)=>sum+row.currentForecast.seconds,0):null;
  const actualSeconds=eligible.length?eligible.reduce((sum,row)=>sum+row.expected.actualSeconds,0):null;
  const varianceSeconds=forecastSeconds==null?null:actualSeconds-forecastSeconds;
  return {completed:completed.length,eligible:eligible.length,excluded:completed.length-eligible.length,
    forecastSeconds,actualSeconds,varianceSeconds,fraction:forecastSeconds>0?varianceSeconds/forecastSeconds:null,
    awaitingReview:rows.filter(row=>row.evidence?.pending>0).length};
}

function aggregateRequirementPerformance(models,phase,requirement) {
  const groups=new Map();
  for(const model of models) {
    if(!model.finalizedComplete||!model.currentForecast)continue;
    for(const row of model.requirements) {
      if(phase&&row.phase!==phase || requirement&&!row.name.toLowerCase().includes(String(requirement).toLowerCase()))continue;
      const key=JSON.stringify([model.itemId,model.currentForecast.profileVersionId,model.currentForecast.scope,row.id]);
      if(!groups.has(key))groups.set(key,{product:model.product,version:model.currentForecast.version,
        name:row.name,phase:row.phase,total:0,attributed:0,actualSeconds:0,forecastSeconds:0});
      const group=groups.get(key);
      group.total++;
      const actual=row.reviewedLaborSeconds??row.attributedSeconds;
      if(actual==null||row.approvedSeconds===null)continue;
      group.attributed++;
      group.actualSeconds+=actual;
      group.forecastSeconds+=row.approvedSeconds;
    }
  }
  return [...groups.values()].map(row=>({...row,
    varianceSeconds:row.attributed ? row.actualSeconds-row.forecastSeconds:null,
    fraction:row.forecastSeconds>0?(row.actualSeconds-row.forecastSeconds)/row.forecastSeconds:null}));
}

module.exports={aggregatePerformance,aggregateRequirementPerformance,performanceTotals};
