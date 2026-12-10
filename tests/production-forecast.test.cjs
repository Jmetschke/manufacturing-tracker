const { test } = require('node:test');
const assert = require('node:assert/strict');
const { estimateRequirement, estimateBatch } = require('../server/production-forecast');
const { groupingSuggestions, groupingFor } = require('../server/production-grouped-tasks');

const basis = unit => ({unit, confirmed:true});
const convert = (method, factor, rounding = 'exact') => ({method,factor,rounding,confirmed:true});
const profile = { batchBasis:basis('piece') };

function grouped(name, size, seconds, rounding = 'down') {
  return {
    id:name, name, phase:'Packaging', disposition:'included', designation:'required', handledPieceLabor:true,
    taskBasis:basis('piece'), timingBasis:basis('piece'), outputBasis:basis(name.startsWith('Bagging') ? 'bag' : 'other: group'),
    scheduleConversion:convert('unit',1), outputSource:'handled', outputConversion:convert('group',size,rounding),
    labor:{method:'quantity',waitingSeconds:90}, approval:{source:'exact',basis:'piece',mode:'seconds-per-unit',seconds}
  };
}

test("A: Counting (5's) uses 5,000 pieces for labor and reports 1,000 finished groups", () => {
  const result = estimateRequirement(profile,grouped("Counting (5's)",5,4),5000);
  assert.equal(result.handledPieces,5000);
  assert.equal(result.laborQuantity,5000);
  assert.equal(result.finishedOutputQuantity,1000);
  assert.equal(result.laborSeconds,20000);
  assert.ok(Math.abs(result.personHours - 5.555556) < 0.000001);
  assert.equal(result.waitingSeconds,90);
});

test("B: Bagging (20's) uses 5,000 pieces for labor and reports 250 bags and 250 bags of material", () => {
  const req = grouped("Bagging (20's)",20,8);
  req.packagingMaterials = [{name:'Sealable bag',basis:basis('bag'),conversion:convert('unit',1)}];
  const result = estimateRequirement(profile,req,5000);
  assert.equal(result.handledPieces,5000);
  assert.equal(result.laborQuantity,5000);
  assert.equal(result.finishedOutputQuantity,250);
  assert.deepEqual(result.packagingMaterials,[{name:'Sealable bag',quantity:250,basis:'bag'}]);
  assert.equal(result.laborSeconds,40000);
  assert.ok(Math.abs(result.personHours - 11.111111) < 0.000001);
});

test('C: Output-only grouping and the amount of packaging material do not affect the approved piece rate or labor', () => {
  const req = grouped('Example',5,4);
  const records = [5,10,20,25].map(size => estimateRequirement(profile,{...req,outputConversion:convert('group',size)},5000));
  assert.deepEqual(records.map(row => row.finishedOutputQuantity),[1000,500,250,200]);
  assert.deepEqual(records.map(row => row.laborSeconds),[20000,20000,20000,20000]);
  assert.deepEqual(records.map(row => row.approvedRate.seconds),[4,4,4,4]);
});

test('D: An explicitly approved package rate uses package work quantity', () => {
  const req = {
    ...grouped('Seal packages',20,8),handledPieceLabor:false,taskBasis:basis('package'),timingBasis:basis('package'),
    outputBasis:basis('package'),outputSource:'task',scheduleConversion:convert('group',20,'down'),
    handledConversion:convert('unit',1), outputConversion:convert('unit',1),
    approval:{source:'exact',mode:'seconds-per-unit',basis:'package',seconds:8}
  };
  const row = estimateRequirement(profile,req,5000);
  assert.equal(row.handledPieces,5000);
  assert.equal(row.laborQuantity,250);
  assert.equal(row.finishedOutputQuantity,250);
  assert.equal(row.laborBasis,'package');
  assert.equal(row.laborSeconds,2000);
});

test('E: Partial output groups round separately from pieces handled', () => {
  const req = grouped('Counting',5,4);
  const compare = rounding => estimateRequirement(profile,{...req,outputConversion:convert('group',5,rounding)},5003);
  assert.equal(compare('down').finishedOutputQuantity,1000);
  assert.equal(compare('up').finishedOutputQuantity,1001);
  for (const rule of ['down','up','nearest','exact']) {
    const row = compare(rule);
    assert.equal(row.handledPieces,5003);
    assert.equal(row.laborQuantity,5003);
    assert.equal(row.laborSeconds,20012);
  }
});

test('F: Missing and incompatible bases or approvals leave labor unresolved while independent output stays available', () => {
  const req = grouped('Counting',5,4);
  for (const change of [
    {approval:null}, {timingBasis:{unit:null,confirmed:false}}, {approval:{...req.approval,basis:'bag'}},
    {timingConversion:convert('group',5)}, {handledConversion:convert('group',5)}
  ]) {
    const row = estimateRequirement(profile,{...req,...change},5000);
    assert.equal(row.laborSeconds,null);
    assert.ok(row.issues.length);
  }
  const incompatible = estimateRequirement(profile,{...req,approval:{...req.approval,basis:'bag'}},5000);
  assert.equal(incompatible.finishedOutputQuantity,1000);
  const noOutput = estimateRequirement(profile,{...req,outputBasis:{unit:null,confirmed:false}},5000);
  assert.equal(noOutput.finishedOutputQuantity,null);
  assert.equal(noOutput.laborSeconds,20000);
});

test('Batch preview separates selected alternatives and preserves a missing labor total', () => {
  const a = grouped('Count',5,4);
  const b = {...grouped('Bag',20,8),designation:'conditional',alternative:'bag methods',approval:null};
  const c = {...grouped('Bag by hand',20,6),designation:'conditional',alternative:'Bag methods'};
  const version = { id:'published-version',version:2,config:profile,requirements:[a,b,c] };
  const result = estimateBatch(version,5000,[b.id]);
  assert.equal(result.totalLaborSeconds,null);
  assert.equal(result.knownLaborSeconds,20000);
  assert.equal(result.unresolved,1);
  assert.equal(estimateBatch(version,5000,[c.id]).totalLaborSeconds,50000);
  assert.throws(() => estimateBatch(version,5000,[b.id,c.id]),/at most one/);
});

test('Grouped task suggestions recognize catalog aliases without guessing ambiguous or unrelated mappings', () => {
  const suggestions = groupingSuggestions([
    {id:1,name:'Counting (5’s)'},{id:2,name:"Bagging (SB 25's)"},{id:3,name:'Swag Counting'},
    {id:4,name:"Bagging (20's)"},{id:5,name:'BAGGING (20’S)'},{id:6,name:'Counting/Verifying Order'}
  ]);
  assert.equal(groupingFor({taskId:1,timingTaskId:1},suggestions).groupSize,5);
  assert.equal(groupingFor({timingTaskId:2},suggestions).groupSize,25);
  for (const taskId of [3,4,5,6]) assert.equal(groupingFor({taskId},suggestions),null);
  assert.equal(groupingFor({taskId:1,timingTaskId:3},suggestions),null);
});
