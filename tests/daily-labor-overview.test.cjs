const assert=require('node:assert/strict');
const {test}=require('node:test');
const create=require('../server/daily-labor-overview');

test('daily overview uses admin capacity totals and exposes dated work without personal records',async()=>{
  const day={scheduled:3,gross:8.5,absences:8,breaks:.5,commitments:0,available:0,
    demandComplete:true,availabilityComplete:true,capacity:{complete:true,shortage:3,unused:0},
    creditedAllocations:['one','two'],creditedLegacy:[],workers:[{name:'Personal',absenceReason:'Private reason'}]};
  const scheduled=[
    {id:'one',batchId:'earlier',requirementId:'prep',product:'Sample',requirement:'Process',
      cookDate:'2026-12-15',hours:1,employee:'Private',planning:{remainingSeconds:3600,confirmed:{count:1,eligibleCount:2}}},
    {id:'two',batchId:'earlier',requirementId:'prep',product:'Sample',requirement:'Process',
      cookDate:'2026-12-15',hours:2,employee:'Other'},
    {id:'stale',batchId:'earlier',requirementId:'prep',hours:25}
  ];
  const read=create({location:'NY',clock:()=>new Date('2026-12-17T02:00:00Z'),
    capacity:{dashboard:async(from,to)=>{
      assert.deepEqual([from,to],['2026-12-16','2026-12-16']);
      return {days:[day]};
    }},
    outstanding:{schedule:async()=>scheduled,operationsSummary:async()=>({scheduledCount:0,cooks:[]})},
    labor:{operationsActivity:async()=>({finalizedMs:7200000,sessions:[{employee:'Private'}]})}
  });
  const result=await read();
  assert.deepEqual([result.location,result.date,result.neededHours,result.scheduledHours,result.availableHours,result.absenceHours],
    ['NY','2026-12-16',3,8.5,0,8]);
  assert.equal(result.comparison.shortage,3);
  assert.equal(result.actualFinalizedHours,2);
  assert.equal(result.remainingHours,1);
  assert.equal(result.remainingAvailableHours,null);
  assert.equal(result.work[0].hours,3);
  assert.equal(result.work[0].cookDate,'2026-12-15');
  assert.doesNotMatch(JSON.stringify(result),/Private|Personal|workers|employee|absenceReason/);
  scheduled[0].sharedWithOtherDates=true;
  assert.equal((await read()).remainingHours,null);
  day.demandComplete=false;day.availabilityComplete=false;day.available=null;
  day.capacity={complete:false,shortage:null,unused:null};
  const incomplete=await read();
  assert.equal(incomplete.neededHours,3);
  assert.equal(incomplete.availableHours,null);
  assert.equal(incomplete.comparison.complete,false);
});
