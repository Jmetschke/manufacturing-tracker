const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calculateManufacturingProgress,measurementScope } = require('../server/manufacturing-progress');

const hour = 3600;
const estimate = (id, hours, setup = 0, basis = 'piece') => ({
  id, name: id, laborSeconds: hours * hour, variableLaborSeconds: (hours - setup) * hour,
  laborBasis: basis, laborQuantity: basis === 'occurrence' ? 4 : 5000
});
const record = (revision, rows, total, reviewNeeded = false, pending = []) => ({
  id: String(revision), revision, reviewNeeded, profile_version_id: 'profile',
  estimate: { rows, pending, totalLaborSeconds: total == null ? null : total * hour }
});
const report = (requirements, snapshots, extra) => calculateManufacturingProgress({
  batch: { id: 'fixture', requirements }, snapshots, ...extra
});

test('approved milestones use pooled finalized labor without changing manually confirmed work', () => {
  const requirements = [
    { id: 'cook', status: 'completed' },
    { id: 'process', status: 'partial', progress: 50, review: { dependencies: [{ id: 'cook' }] } },
    { id: 'pack', status: 'ready', overdue: true, review: { dependencies: [{ id: 'process' }] } }
  ];
  const revised = record(2, [estimate('cook', 5, 5), estimate('process', 15, 3), estimate('pack', 20, 2)], 40);
  const input = { actual: { finalized: 23 * hour * 1000, open: 2, pending: 1, unlinked: 1 },
    attribution: { seconds: 360 }, output: { groups: [{ basis: 'piece', accepted: 5000 }] } };
  const model = report(requirements, [record(1, revised.estimate.rows, 38), revised], input);
  assert.equal(model.originalForecast.seconds, 38 * hour);
  assert.equal(model.confirmed.laborFraction, 5 / 40);
  assert.equal(model.expected.actualSeconds, 23 * hour);
  assert.equal(model.expected.milestones.find(row => row.id === 'process').exceededWithoutConfirmation, true);
  assert.equal(model.requirements.find(row => row.id === 'process').status, 'partial');
  assert.equal(model.remaining.seconds,null);
  assert.equal(model.remaining.knownSeconds,29 * hour);
  assert.equal(model.remaining.minimumKnownSeconds,6 * hour);
  assert.deepEqual(model.variance.overdueRequirementIds, ['pack']);
  assert.equal(model.variance.actualOverApprovedSeconds, 0);
});

test('parallel work and administrative closure keep milestone and remaining uncertainty visible', () => {
  const snapshots = [
    record(2, [estimate('cook', 10), estimate('pack', 10)], 20, true),
    record(1, [estimate('cook', 5), estimate('pack', 8)], 13)
  ];
  const model = report([{ id: 'cook', status: 'ready' }, { id: 'pack', status: 'closed' }], snapshots, {
    actual: { finalized: 15 * hour * 1000 }
  });
  assert.equal(model.currentForecast.revision, 1);
  assert.ok(model.expected.milestones.every(row=>row.expectedState==='uncertain'));
  assert.equal(model.confirmed.count, 0);
  assert.equal(model.remaining.seconds, null);
  assert.equal(model.remaining.knownSeconds, 5 * hour);
  assert.equal(model.variance.actualOverApprovedSeconds, 2 * hour);
});

test('only explicitly reviewed compatible evidence reduces labor and never completes work', () => {
  const rows = [estimate('pieces', 10, 2), estimate('groups', 12, 12, 'occurrence')];
  const requirements = rows.map(row => ({ id: row.id, status: 'ready' }));
  const snapshot = record(1, rows, 22);
  const quantities = { pieces: { confirmed: true, basis: 'bag', completed: 5000 },
    groups: { confirmed: true, basis: 'occurrence', completed: 3 } };
  const result = report(requirements, [snapshot], { reviewedQuantities: quantities });
  assert.equal(result.remaining.seconds,null);
  assert.equal(result.remaining.knownSeconds,13 * hour);
  assert.equal(result.requirements[1].remaining.source, 'reviewed_occurrences');
  assert.equal(result.requirements[1].status, 'ready');
  assert.equal(result.confirmed.count, 0);
  assert.equal(result.expected.actualSeconds, null);
});

test('missing estimates and conditions never become a complete zero estimate', () => {
  const model = report([], [record(1, [{ id: 'cook', laborSeconds: null }], null, false, [{ id: 'condition' }])]);
  assert.equal(model.confirmed.laborFraction, null);
  assert.equal(model.remaining.seconds, null);
  assert.equal(model.remaining.knownSeconds, null);
  assert.deepEqual(model.remaining.unresolvedRequirementIds, ['cook', 'condition']);
});

const finished=hours=>({finalized:hours*hour*1000});
const one=(hours,status='ready',properties={},extra={})=>report([{id:'work',status,...properties}],[
  record(1,[estimate('work',hours)],hours)],extra);
const sequence=[
  ['Cooking',5],['Processing',15],['Counting',5],['Bagging',10],['Sealing and labeling',5]
];
const series=sequence.map(([id,amount])=>estimate(id,amount));
const sequential=sequence.map(([id],index)=>({id,status:'ready',
  review:{dependencies:index?[{id:sequence[index-1][0],waitHours:24}]:[]}}));
const forty=record(1,series,40);

test('B: finalized labor is 60% of forty hours while completion stays unconfirmed',()=>{
  const model=one(40,'ready',{}, {actual:{...finished(24),provisional:2*hour*1000}});
  assert.equal(model.expected.laborFraction,.6);
  assert.equal(model.expected.provisionalSeconds,2*hour);
  assert.equal(model.confirmed.count,0);
});
test('C: completed requirements worth 20 hours yield 50% confirmed labor-weighted progress',()=>{
  const model=report(sequential.map((row,index)=>({...row,status:index<2?'completed':'ready'})),[forty]);
  assert.equal(model.confirmed.laborFraction,.5);
  assert.equal(model.confirmed.count,2);
});
test('D: approved sequence gives thresholds and progress checks without counting waiting as labor',()=>{
  const at24=report(sequential,[forty],{actual:finished(24)});
  assert.equal(at24.expected.milestones[2].expectedState,'in_progress');
  const at26=report(sequential,[forty],{actual:finished(26)});
  assert.deepEqual(at26.expected.milestones.map(row=>row.expectedAtSeconds/hour),[5,20,25,35,40]);
  assert.equal(at26.expected.milestones[2].exceededWithoutConfirmation,true);
  assert.equal(at26.requirements[2].status,'ready');
});
test('E: parallel tasks stay individually uncertain without attribution',()=>{
  const model=report(sequential.map(row=>({...row,review:{}})),[forty],{actual:finished(26)});
  assert.equal(model.expected.laborFraction,.65);
  assert.ok(model.expected.milestones.every(row=>row.expectedState==='uncertain'));
});
test('F: a 25% estimate reduces 12 variable hours to nine',()=>{
  assert.equal(one(12,'partial',{progress:25}).remaining.seconds,9*hour);
});
test('G: unknown progress keeps full forecast in the planning subtotal',()=>{
  const model=one(10,'ready',{}, {actual:finished(4)});
  assert.equal(model.remaining.seconds,null);
  assert.equal(model.remaining.knownSeconds,10*hour);
  assert.equal(one(10,'not_started').remaining.seconds,10*hour);
});
test('H: approved setup completion leaves four variable hours at 50 percent',()=>{
  const snapshot=record(1,[estimate('work',10,2)],10);
  const run=setupComplete=>report([{id:'work',status:'partial',progress:50,review:{setupComplete}}],[snapshot]);
  assert.equal(run(true).remaining.seconds,4*hour);
  assert.equal(run(null).remaining.knownSeconds,6*hour);
  assert.equal(run(null).remaining.seconds,null);
});
test('I: 26 finalized plus 15 remaining projects 41 hours and one hour variance',()=>{
  const model=report([{id:'done',status:'completed'},{id:'left',status:'not_started'}],
    [record(1,[estimate('done',25),estimate('left',15)],40)],{actual:finished(26)});
  assert.equal(model.variance.projection,41*hour);
  assert.equal(model.variance.projectedVariance,hour);
});
test('J: 45 person-hours against 40 retains 112.5 percent and leaves work open',()=>{
  const model=one(40,'ready',{}, {actual:finished(45)});
  assert.equal(model.expected.laborFraction,1.125);
  assert.equal(model.variance.actualOverApprovedSeconds,5*hour);
  assert.equal(model.confirmed.count,0);
});
test('K: approved reschedule preserves progress while provisional persistence suppresses date claims',()=>{
  const snapshot=record(1,[{...estimate('work',40),phase:'Cooking'}],40);
  snapshot.batch={date:'2026-12-11'};
  const review=[{id:'work',status:'not_started',overdue:true}];
  const original=report(review,[snapshot],{actual:finished(10),today:'2026-12-13',
    batch:{id:'fixture',cookDate:'2026-12-11',requirements:review}});
  assert.ok(original.schedule.overdueCook);
  const moved=report(review.map(row=>({...row,overdue:false})),[snapshot],{actual:finished(10),today:'2026-12-13',
    batch:{id:'fixture',cookDate:'2026-12-14',requirements:review.map(row=>({...row,overdue:false}))},
    schedule:[{source:'2026-12-11',target:'2026-12-14',status:'done'}]});
  assert.equal(moved.schedule.originalCookDate,'2026-12-11');
  assert.equal(moved.schedule.overdueCook,false);
  assert.equal(moved.expected.laborFraction,original.expected.laborFraction);
  assert.deepEqual(moved.originalForecast,original.originalForecast);
  const pending=report(review,[snapshot],{schedule:[{status:'pending'}]});
  assert.equal(pending.schedule.cookDate,null);
  assert.deepEqual(pending.variance.overdueRequirementIds,[]);
});
test('L: compatible revision retains both actual comparisons at completion',()=>{
  const model=report([{id:'work',status:'completed'}],[
    record(1,[estimate('work',40)],40),record(2,[estimate('work',45)],45)],{actual:finished(48)});
  assert.equal(model.variance.finalizedOriginalVariance,8*hour);
  assert.equal(model.variance.finalizedRevisedVariance,3*hour);
});
test('M: 15 remaining and ten compatible future hours gives a five-hour gap',()=>{
  const model=one(15,'not_started',{allocations:[{snapshot_id:'1',work_date:'2026-12-14',minutes:600}]},
    {today:'2026-12-11'});
  assert.equal(model.requirements[0].gapSeconds,5*hour);
  assert.equal(model.requirements[0].futureSeconds,10*hour);
});
test('N: grouped output is separate from the approved piece-based work in each requirement',()=>{
  const count={...estimate('count',10),finishedOutputQuantity:1000,finishedOutputBasis:'group'};
  const bag={...estimate('bag',15),finishedOutputQuantity:250,finishedOutputBasis:'bag'};
  const model=report([{id:'count',status:'ready'},{id:'bag',status:'ready'}],[record(1,[count,bag],25)],
    {output:{groups:[{batch_task_id:'count',basis:'group',accepted:1000},{batch_task_id:'bag',basis:'bag',accepted:250}]}});
  assert.equal(count.laborQuantity,5000);assert.equal(bag.laborQuantity,5000);
  assert.equal(model.confirmed.count,0);assert.equal(model.remaining.knownSeconds,25*hour);
  assert.deepEqual(model.evidence.output.map(row=>row.accepted),[1000,250]);
});
test('O: weighted performance uses the aggregate forecast denominator',()=>{
  const {aggregatePerformance}=require('../server/production-performance');
  const [group]=aggregatePerformance([one(10,'completed',{}, {actual:finished(12)}),
    one(30,'completed',{}, {actual:finished(33)})].map(row=>({...row,itemId:1,product:'Example'})));
  assert.equal(group.batchCount,2);assert.equal(group.forecastSeconds,40*hour);
  assert.equal(group.actualSeconds,45*hour);assert.equal(group.fraction,.125);
});
test('P: a missing required estimate suppresses expected percentage and complete projection',()=>{
  const model=report([{id:'work',status:'not_started'}],[
    record(1,[estimate('work',10),{id:'missing',laborSeconds:null}],null)],{actual:finished(6)});
  assert.equal(model.expected.laborFraction,null);
  assert.equal(model.remaining.knownSeconds,10*hour);
  assert.equal(model.variance.projection,null);
});
test('conflicting evidence, selected rework and forecast scope changes require explicit review',()=>{
  const disagreement=one(10,'partial',{progress:25},{reviewedQuantities:{work:{confirmed:true,basis:'piece',completed:4500}}});
  assert.equal(disagreement.requirements[0].remaining.conflict,true);
  assert.equal(disagreement.remaining.seconds,null);
  const extra=one(10,'completed',{review:{reworkSeconds:2*hour}},{actual:finished(10)});
  assert.equal(extra.remaining.seconds,2*hour);
  const revised={...estimate('work',12),laborQuantity:6000};
  const snapshots=[record(1,[estimate('work',10)],10),record(2,[revised],12)];
  const stale=report([{id:'work',status:'completed',review:{measurementScope:measurementScope(estimate('work',10))}}],snapshots,{actual:finished(10)});
  assert.equal(stale.scopeChanges,true);assert.equal(stale.confirmed.count,0);
  const reviewed=report([{id:'work',status:'completed',review:{measurementScope:measurementScope(revised)}}],snapshots,{actual:finished(10)});
  assert.equal(reviewed.confirmed.count,1);assert.equal(reviewed.variance.finalizedOriginalVariance,null);
});
test('attribution supports a unique requirement and does not add to finalized production labor',()=>{
  const rows=[{...estimate('work',10),taskId:22},{...estimate('other',10),taskId:23}];
  const model=report(rows.map(row=>({id:row.id,status:'ready'})),[record(1,rows,20)],{actual:finished(12),
    attribution:{milliseconds:11*hour*1000,tasks:{22:11*hour*1000}}});
  assert.equal(model.expected.actualSeconds,12*hour);
  assert.equal(model.expected.milestones[0].exceededWithoutConfirmation,true);
  assert.equal(model.expected.milestones[1].expectedState,'uncertain');
});

test('requirement reporting compares attributed records without distributing pooled labor',()=>{
  const {aggregateRequirementPerformance}=require('../server/production-performance');
  const snapshots=[record(1,[{...estimate('work',10),taskId:8}],10)];
  const results=[report([{id:'work',status:'completed'}],snapshots,
    {actual:finished(10),attribution:{tasks:{8:7*hour*1000}}}),
    report([{id:'work',status:'completed'}],snapshots,{actual:finished(15)})];
  const [group]=aggregateRequirementPerformance(results);
  assert.deepEqual([group.total,group.attributed,group.actualSeconds,group.forecastSeconds,group.varianceSeconds],
    [2,1,7*hour,10*hour,-3*hour]);
});

test('performance totals use the same comparable cohorts for estimate and actual labor',()=>{
  const {performanceTotals}=require('../server/production-performance');
  const row=(estimate,actual,eligible=true)=>({classification:'completed',finalizedComplete:eligible,
    currentForecast:{seconds:estimate},expected:{actualSeconds:actual},evidence:{pending:eligible?0:1}});
  const total=performanceTotals([row(60,90),row(120,60),row(1000,999,false)]);
  assert.deepEqual(total,{completed:3,eligible:2,excluded:1,forecastSeconds:180,actualSeconds:150,
    varianceSeconds:-30,fraction:-1/6,awaitingReview:1});
  assert.equal(performanceTotals([row(0,5)]).fraction,null);
  assert.equal(performanceTotals([]).actualSeconds,null);
});

test('reviewed inclusive process totals supplement recorded labor once and leave unknown work uncertain',()=>{
  const requirements=[{id:'cook',name:'Cooking',phase:'Cooking',processKey:'cooking',status:'completed',measurementScope:'cook-scope'},
    {id:'pack',name:'Packaging',phase:'Packaging',processKey:'packaging',status:'ready',measurementScope:'pack-scope'}];
  const batch={id:'fixture',cookDate:'2026-12-28',processPlan:{},requirements};
  const actual={finalized:3600000,open:0,pending:0,unlinked:0};
  const allocation={rows:[{id:'cook',directMs:3600000,allocatedMs:0,reviewedTotalMs:5400000,manualAdditionalMs:1800000},
    {id:'pack',directMs:0,allocatedMs:0,reviewedTotalMs:null,manualAdditionalMs:null}]};
  const first=calculateManufacturingProgress({batch,actual,laborAllocation:allocation});
  assert.equal(first.expected.recordedActualSeconds,3600);
  assert.equal(first.expected.reviewedAdditionalSeconds,1800);
  assert.equal(first.expected.actualSeconds,5400);
  assert.equal(first.requirements[0].reviewedLaborSeconds,5400);
  assert.equal(first.requirements[1].reviewedLaborSeconds,null);
  assert.equal(first.requirements[0].remaining.seconds,0);
  assert.equal(first.requirements[1].remaining.seconds,null);
  assert.equal(first.finalizedComplete,false);
  allocation.rows[0]={...allocation.rows[0],reviewedTotalMs:7200000,manualAdditionalMs:3600000};
  const corrected=calculateManufacturingProgress({batch,actual,laborAllocation:allocation});
  assert.equal(corrected.expected.actualSeconds,7200);
  allocation.rows[0].manualAdditionalMs=null;
  const unresolved=calculateManufacturingProgress({batch,actual,laborAllocation:allocation});
  assert.equal(unresolved.expected.actualSeconds,3600);
  assert.equal(unresolved.requirements[0].reviewedLaborSeconds,7200);
  assert.equal(unresolved.variance.projection,null);
  assert.ok(unresolved.warnings.some(warning=>warning.includes('Resolve employee labor allocations')));
});
