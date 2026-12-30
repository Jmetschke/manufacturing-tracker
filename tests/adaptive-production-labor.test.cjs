const {test}=require('node:test');const assert=require('node:assert/strict');
const {reconcile,laborComparisons,totalAt,validateSessions}=require('../server/adaptive-production-labor');
const keys=['cooking','postCookingProcessing','packaging','sealed','counted','finalCountEnteredMetrc'];
const manual=Object.fromEntries(keys.map((key,index)=>[key,{source:'local_manual',referenceQuantity:1000,fixedSeconds:0,secondsPerUnit:[10,6,16,4,3,1][index]*3.6}]));
const sample=(quantity,hours,processSeconds={})=>({id:'sample'+quantity,batchId:'batch'+quantity,quantity,seconds:hours*3600,processSeconds});
const hours=(rates,quantity)=>keys.map(key=>totalAt(rates[key],quantity)/3600);
test('40 hour manual distribution reconciles to 30 hours without inventing task measurements',()=>{
 const result=reconcile(manual,[sample(1000,30)],keys);assert.deepEqual(hours(result.rates,1000).map(value=>Number(value.toFixed(8))),[7.5,4.5,12,3,2.25,.75]);assert.equal(result.sample.secondsPerUnit,108);assert.equal(result.rates.cooking.source,'local_reconciled');assert.equal(result.rates.cooking.original,manual.cooking);assert.deepEqual(result.issues,[]);
});
test('weighted quantity samples and fixed components preserve the original labor shape',()=>{
 const mixed={...manual,cooking:{...manual.cooking,fixedSeconds:18000,secondsPerUnit:18}};
 const samples=[sample(1000,30),sample(2000,50)];const result=reconcile(mixed,samples,keys);
 assert.equal(result.sample.secondsPerUnit,80*3600/3000);
 assert.ok(Math.abs(samples.reduce((sum,row)=>sum+hours(result.rates,row.quantity).reduce((a,b)=>a+b),0)-80)<1e-8);
 assert.equal(result.rates.cooking.fixedSeconds/result.rates.cooking.secondsPerUnit,1000);
});
test('comparison preserves original manual and previous effective values through multiple verified batches and grouped edits',()=>{
 const events=keys.map(key=>({...manual[key],id:key,process_key:key,recorded_at:'2026-12-01',requestHash:'initial'}));
 const first={...sample(1000,30),recordedAt:'2026-12-02',unit:'piece'},second={...sample(2000,50),recordedAt:'2026-12-03',unit:'piece'};
 const calculate=(records,changes=events,baseline=manual)=>laborComparisons({keys,quantity:1000,initialManual:{},events:changes,records,currentRates:reconcile(baseline,records,keys).rates});
 const asHours=values=>Object.values(values).map(v=>Number((v/3600).toFixed(8)));
 const initial=calculate([first]);assert.deepEqual(asHours(initial.previous),[10,6,16,4,3,1]);assert.deepEqual(asHours(initial.current),[7.5,4.5,12,3,2.25,.75]);
 const next=calculate([first,second]);assert.deepEqual(asHours(next.previous),asHours(initial.current));assert.deepEqual(next.original,initial.original);assert.equal(next.latestBatch.quantity,2000);assert.equal(next.latestBatch.seconds,180000);
 const edited={...manual,cooking:{...manual.cooking,secondsPerUnit:18},packaging:{...manual.packaging,secondsPerUnit:36}};
 const revisions=['cooking','packaging'].map(key=>({...edited[key],id:key+'2',process_key:key,recorded_at:'2026-12-04',requestHash:'edit'}));
 const after=calculate([first,second],[...events,...revisions],edited);assert.deepEqual(asHours(after.previous),asHours(next.current));assert.deepEqual(after.original,initial.original);
});
test('direct process evidence replaces its share and only the residual is reconciled',()=>{
 const result=reconcile(manual,[sample(1000,30,{cooking:6*3600})],keys);assert.equal(result.rates.cooking.source,'local_completed_batch');assert.ok(Math.abs(hours(result.rates,1000)[0]-6)<1e-8);assert.ok(Math.abs(hours(result.rates,1000).reduce((a,b)=>a+b)-30)<1e-8);assert.equal(result.rates.packaging.source,'local_reconciled');
 const bad=reconcile(manual,[sample(1000,30,{cooking:31*3600})],keys);assert.equal(bad.rates.cooking.source,'local_manual');assert.match(bad.issues[0],/conflict/);
 const incomplete=reconcile({cooking:manual.cooking},[sample(1000,30)],keys);assert.equal(incomplete.rates.packaging,undefined);assert.match(incomplete.issues[0],/distribution/);
});
test('reviewed allocation is preserved against the same evidence and becomes the basis of later reconciliation',()=>{
 const first=sample(1000,30),allocation={id:'revision',evidenceRevisions:[first.id]};
 const revised=Object.fromEntries(keys.map((key,index)=>[key,{...manual[key],secondsPerUnit:[10,4.5,9.5,3,2.25,.75][index]*3.6,allocation,manualRevision:true}]));
 const rounded=rates=>hours(rates,1000).map(value=>Number(value.toFixed(8)));
 assert.deepEqual(rounded(reconcile(revised,[first],keys).rates),[10,4.5,9.5,3,2.25,.75]);
 const separate={...revised,cooking:{...revised.cooking,secondsPerUnit:39.6}};assert.equal(Number(hours(reconcile(separate,[first],keys).rates,1000).reduce((a,b)=>a+b).toFixed(8)),31);
 const second=sample(2000,90),next=reconcile(revised,[first,second],keys);assert.deepEqual(rounded(next.rates),[13.33333333,6,12.66666667,4,3,1]);assert.equal(next.rates.cooking.source,'local_reconciled');
 const direct={...first,id:'review-with-attribution',processSeconds:{cooking:21600}},measured=reconcile(revised,[direct],keys);assert.equal(measured.rates.cooking.source,'local_completed_batch');assert.equal(Number(hours(measured.rates,1000)[2].toFixed(8)),11.4);
});
test('interactive revision keeps recorded task measurements protected and later samples use revised proportions',()=>{
 const first={...sample(1000,30),id:'first'},second={...sample(1000,26),id:'second',batchId:'second'},third={...sample(1000,34),id:'third',batchId:'third'};
 const allocation={id:'interactive',evidenceRevisions:['first','second'],protectMeasured:true},revised=Object.fromEntries(keys.map((key,i)=>[key,{...manual[key],secondsPerUnit:[11,4.2,7.2,2.8,2.1,.7][i]*3.6,allocation,manualRevision:true}]));
 const rounded=rates=>hours(rates,1000).map(value=>Number(value.toFixed(6)));
 assert.deepEqual(rounded(reconcile(revised,[first,second],keys).rates),[11,4.2,7.2,2.8,2.1,.7]);const next=reconcile(revised,[first,second,third],keys);assert.deepEqual(rounded(next.rates),[11.785714,4.5,7.714286,3,2.25,.75]);
 const attributable={...second,processSeconds:{cooking:11*3600}},protectedResult=reconcile(revised,[first,attributable],keys);assert.deepEqual(rounded(protectedResult.rates),[11,4.2,7.2,2.8,2.1,.7]);assert.equal(protectedResult.rates.cooking.source,'local_completed_batch');assert.equal(protectedResult.rates.cooking.sample.seconds,39600);
});
test('labor verification counts simultaneous distinct employees and rejects unresolved or overlapping records',()=>{
 const row={id:'one',batch_id:'batch',item_id:2,employee_id:1,started_at:'2026-12-29T08:00:00Z',finished_at:'2026-12-29T09:00:00Z',active_ms:3600000,status:'finished',review_status:'none'};
 const batch={id:'batch',itemId:2,processPlan:{}};assert.equal(validateSessions([row,{...row,id:'two',employee_id:2}],batch),7200);
 assert.throws(()=>validateSessions([row,{...row,id:'two'}],batch),/Overlapping/);assert.throws(()=>validateSessions([{...row,status:'running'}],batch),/Resolve/);assert.throws(()=>validateSessions([row],{...batch,processPlan:{transition:{recordedAt:'2026-12-30'}}}),/pre-transition/);
});
