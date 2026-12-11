function aggregatePerformance(rows) {
  const groups=new Map();
  for(const row of rows) {
    const forecast=row.currentForecast;
    if(!row.finalizedComplete||!forecast||!row.itemId)continue;
    const key=JSON.stringify([row.itemId,forecast.profileVersionId,forecast.scope]);
    if(!groups.has(key))groups.set(key,{product:row.product,itemId:row.itemId,version:forecast.version,
      batchCount:0,forecastSeconds:0,actualSeconds:0,quantity:JSON.parse(forecast.scope)[1],basis:JSON.parse(forecast.scope)[0]});
    const group=groups.get(key);
    group.batchCount++;
    group.forecastSeconds+=forecast.seconds;
    group.actualSeconds+=row.expected.actualSeconds;
  }
  return [...groups.values()].map(row=>{
    const varianceSeconds=row.actualSeconds-row.forecastSeconds;
    return {...row,varianceSeconds,fraction:row.forecastSeconds>0?varianceSeconds/row.forecastSeconds:null,
      limitedSample:row.batchCount<3};
  });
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
      if(row.attributedSeconds===null||row.approvedSeconds===null)continue;
      group.attributed++;
      group.actualSeconds+=row.attributedSeconds;
      group.forecastSeconds+=row.approvedSeconds;
    }
  }
  return [...groups.values()].map(row=>({...row,
    varianceSeconds:row.attributed ? row.actualSeconds-row.forecastSeconds:null,
    fraction:row.forecastSeconds>0?(row.actualSeconds-row.forecastSeconds)/row.forecastSeconds:null}));
}

module.exports={aggregatePerformance,aggregateRequirementPerformance};
