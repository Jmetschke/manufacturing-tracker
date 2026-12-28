const {test} = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');
const create = require('../server/production-card-forecasts');
const {batchInput} = require('../server/production-forecast-snapshots');

function fixture() {
  const first = randomUUID(), second = randomUUID(), missing = randomUUID(), stale = randomUUID();
  const date = '2026-12-07';
  const estimate = (amount,total=amount) => ({
    totalLaborSeconds:total,knownLaborSeconds:amount,unresolved:total == null ? 1 : 0,version:2,
    phaseTotals:[{phase:'Packaging',knownLaborSeconds:amount,totalLaborSeconds:total,unresolved:total == null ? 1 : 0}]
  });
  const record = (id,quantity,value,item=1) => ({id:randomUUID(),batch_id:id,item_id:item, profile_version_id:'published',
    batch:batchInput({id,date,item_id:item,label:'Alpha',units:quantity,...(id===second||id===stale?{processPlan:{profileVersionId:'published'}}:{})}),estimate:value});
  const saved = [record(first,'5000',estimate(20000)),record(second,'5000',estimate(4000,null)),record(stale,'4000',estimate(16000))];
  const choices = [
    {id:first,label:'Alpha',date,item_id:1,units:'5000'},
    {id:second,label:'Alpha',date,item_id:1,units:'5000',processPlan:{profileVersionId:'published'}},
    {id:stale,label:'Alpha',date,item_id:1,units:'5000',processPlan:{profileVersionId:'published'}},
    {id:missing,label:'Beta',date,item_id:2,units:''}
  ];
  const items = [{id:1,name:'Alpha'},{id:2,name:'Beta'}];
  let failRange = false, calls = 0;
  const service = create({
    allSql:async query => query.includes('DISTINCT') ? [{item_id:1}] : items,
    calendarRange:async () => {
      if (failRange) throw new Error('calendar read failed');
      return [
        { schedule_date:date,tasks:{batchHijnx:choices.map(row => ({batch_id:row.id,item:row.label,units:row.units,processPlan:row.processPlan})),
          processingTasks:[{batch_id:first,text:'Downstream processing'}]} },
        { schedule_date:'2026-12-08',tasks:{batchHijnx:[{batch_id:first,item:'Alpha',units:'5000'}]} }
      ];
    },
    parseCalendar:tasks => tasks,batchAliases:{},
    snapshots:{
      latestFor:async ids => { calls++; return saved.filter(row => ids.includes(row.batch_id)); },
      history:async id => ({
        batch:batchInput(choices.find(row => row.id===id)),
        snapshots:saved.filter(row=>row.batch_id===id).map(row=>({...row,reviewNeeded:id===stale}))
      }),
      batchById:async id => batchInput(choices.find(row=>row.id===id))
    },
    requirements:{
      versions:async item => item === 1 ? [{id:'published',status:'published'}] : [],
      find:async id=>({id,version:2,config:{standardized:true,batchBasis:{confirmed:true,unit:'piece'}},requirements:[
        {id:randomUUID(),name:'Counting',disposition:'included',designation:'conditional',alternative:'Method',labor:{method:'quantity'},
          taskBasis:{confirmed:false}, timingBasis:{confirmed:false}, mappingIssues:['Unresolved requirement mapping']}
      ]}),
      forecastPreview:async (version,body)=>({version,batchQuantity:body.batchQuantity})
    },
    labor:{choices:async()=>({batches:choices}),batchActual:async()=>({finalized:3600000,open:1,pending:1,unlinked:4})},
    evidence:{attributedBatch:async()=>1500000},
    requireAdmin:(req,res)=>req.admin || (res.status(403).json({}),false)
  });
  return {service,first,second,stale,missing,fail:()=>{failRange=true;},calls:()=>calls};
}

test('visible date and weekly summaries count each cook once and exclude stale and duplicate labor',async () => {
  const {service,first,second,stale,missing,calls} = fixture();
  const range = await service.range('2026-12-06','2026-12-12');
  assert.equal(calls(),1);
  assert.equal(range.cards[first].conflict,true);
  assert.equal(range.cards[first].stale,true);
  assert.equal(range.cards[stale].stale,true);
  assert.equal(range.cards[second].estimate.totalLaborSeconds,null);
  assert.equal(range.cards[missing].profileAvailable,false);
  assert.deepEqual(range.dates['2026-12-07'],range.weeks['2026-12-06']);
  assert.equal(range.weeks['2026-12-06'].batches,4);
  assert.equal(range.weeks['2026-12-06'].knownLaborSeconds,4000);
  assert.equal(range.weeks['2026-12-06'].stale,2);
  assert.equal(range.weeks['2026-12-06'].without,1);
  assert.equal(range.weeks['2026-12-06'].incomplete,1);
  assert.equal(range.dates['2026-12-08'].batches,0);
  assert.equal(range.weeks['2026-12-06'].phases[2].partial,true);
});

test('batch details show prior history, current preview and independent actual labor, and distinguish errors',async () => {
  const {service,first,stale,missing,fail} = fixture();
  const legacy=await service.detail(first);assert.equal(legacy.currentPreview,null);assert.equal(legacy.versions.length,0);assert.equal(legacy.snapshots.length,1);
  const detail = await service.detail(stale);
  assert.equal(detail.snapshots[0].estimate.totalLaborSeconds,16000);
  assert.equal(detail.currentPreview.batchQuantity,5000);
  assert.deepEqual(detail.versions[0].requirements[0].issues,
    ['Missing approved labor rate','Missing quantity basis','Missing quantity conversion','Unresolved requirement mapping']);
  assert.deepEqual(await service.actual(stale),{finalized:3600000,open:1,pending:1,unlinked:4,attributed:1500000});
  assert.equal((await service.detail(missing)).versions.length,0);
  await assert.rejects(service.preview({label:'Alpha',versionId:'published',basis:'bag'}),/scheduled quantity basis/);
  await assert.rejects(service.preview({label:'Beta',versionId:'published',basis:'piece'}),/published production profile/);
  fail();
  await assert.rejects(service.range('2026-12-06','2026-12-12'),/calendar read failed/);
  const routes = [];
  service.register({get:(path,fn)=>routes.push(fn),post:(path,fn)=>routes.push(fn)});
  for (const handler of routes) {
    const result = { status(code) {this.code=code;return this;}, json(){} };
    await handler({admin:false},result);
    assert.equal(result.code,403);
  }
});

test('day editor confirms the calendar first and reports a separate forecast failure', async () => {
  const file = fs.readFileSync('public/admin-calendar-editor.js','utf8');
  const order = [], statuses = [];
  const elements = new Map();
  for (const key of ['schedule_edit_date','scheduleEditor','scheduleSaveButton','scheduleReloadButton']) {
    elements.set(key,{value:'2026-12-07',querySelectorAll:()=>[],setAttribute(){},removeAttribute(){}});
  }
  const context = {
    document:{getElementById:id=>elements.get(id)},scheduleEditorBaseRevision:'original',scheduleDaySavePending:false,
    adminScheduleRows:new Map(),adminScheduleRevisions:new Map(),adminCalendarLoadSequence:0,
    ProductionCardForecasts:{
      capture:()=>[{previousId:null,versionId:'confirmed'}],
      afterCalendarSave:async (queue,result)=>{
        assert.equal(queue[0].previousId,null);
        assert.equal(result.revision,'new');
        order.push('forecast');return 1;
      }
    },
    isWeekendIsoDate:()=>false,buildSchedulePayload:()=>'{ }',setScheduleSaveStatus(){},
    submitCalendarDay:async ()=>{order.push('calendar');return {tasks:'{}',revision:'new'};},
    cancelScheduleEdit:()=>order.push('close'),showMessage:message=>statuses.push(message),
    adminCalendarStartDate:new Date(),dateOnly:value=>value,addDays:value=>value,buildAdminActiveScheduleByDate(){},renderAdminCalendar(){},console
  };
  vm.createContext(context);
  vm.runInContext(file.slice(file.indexOf('async function saveScheduleDay()')),context);
  await context.saveScheduleDay();
  assert.deepEqual(order,['calendar','forecast','close']);
  assert.equal(context.adminScheduleRevisions.get('2026-12-07'),'new');
  assert.match(statuses[0],/Calendar day saved. .* forecast saves could not be confirmed/);
});
