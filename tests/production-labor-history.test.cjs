const {test}=require('node:test');const assert=require('node:assert/strict');
const {calculation,capacityImpact,compactContext,replaceContext}=require('../server/production-labor-history');
const keys=['cooking','postCookingProcessing','packaging','sealed','counted','finalCountEnteredMetrc'];
const state=(hours,source='Reconciled',revisions=['one'])=>({rows:keys.map((key,index)=>({key,name:key,seconds:hours[index]*3600,source,original:null,allocationProportion:hours[index]/hours.reduce((a,b)=>a+b,0)})),sample:{revisions},issues:[]});
test('labor redistribution is distinguished from an increase in overall hours',()=>{
 const previous=state([7.5,4.5,12,3,2.25,.75]),revised=state([10,4.5,9.5,3,2.25,.75],'Manual Revision'),change=calculation(previous,revised,'manual_allocation',20);
 assert.equal(change.difference,0);assert.equal(change.percent,0);assert.equal(change.redistribution,true);assert.equal(change.significantIncrease,false);assert.equal(change.significantProcessIncreases,1);assert.equal(change.rows[0].difference,9000);assert.equal(change.rows[2].difference,-9000);
 const measurement=calculation(revised,state([10,4.5,9.5,3,2.25,.75].map(v=>v*28/30),'Reconciled',['one','two']),'overall_measurement',20);assert.equal(Math.round(measurement.updatedTotal/3600),28);assert.equal(Math.round(measurement.difference/3600),-2);assert.deepEqual(measurement.categories,['overall_measurement','proportional_reconciliation']);assert.equal(measurement.redistribution,false);assert.ok(measurement.notify);
});
test('capacity compares only known shortages and preserves unknown availability',()=>{
 const view=(demand,shortage,known)=>({weekly:{scheduled:demand,unallocated:2},days:[{date:'2026-12-29',scheduled:demand,available:known?8:null,capacity:{shortage},availabilityComplete:known,demandComplete:true}]});
 const impact=capacityImpact(view(7,0,true),view(10,2,true));assert.equal(impact.newShortages.length,1);assert.equal(impact.newShortages[0].updatedShortage,2);assert.equal(capacityImpact(view(7,null,false),view(10,2,true)).newShortages.length,0);
});
test('capacity evidence snapshots isolate product identities and omit employee session details',()=>{
 const original={events:[{item_id:1,id:'a',payload:'stored'},{item_id:2,id:'b'}],full:new Map([['a',{batchId:'a',itemId:1,sessions:[{employeeName:'private'}]}],['b',{batchId:'b',itemId:2}]]),settings:new Map([[1,{quantity:100}],[2,{quantity:200}]])};
 const snapshot=compactContext(original,1);assert.equal(snapshot.events.length,1);assert.equal(snapshot.full[0].sessions,undefined);const result=replaceContext(original,1,{...snapshot,events:[],full:[],setting:null});assert.deepEqual(result.events.map(row=>row.id),['b']);assert.deepEqual([...result.full.keys()],['b']);assert.equal(result.settings.get(2).quantity,200);
});
