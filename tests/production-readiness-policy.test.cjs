const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DEFAULT_CUTOFF,originalProductionDate}=require('../server/production-readiness-policy');
test('readiness cutoff follows original cook date across reschedules and preserves the inclusive boundary',()=>{
  const moved={cookDate:'2026-12-20'},history=[{status:'aborted',source:'2026-12-12'},{status:'done',source:'2026-12-14'},{status:'done',source:'2026-12-18'}];
  assert.equal(originalProductionDate(moved,history),'2026-12-14');
  assert.ok(originalProductionDate(moved,history)<DEFAULT_CUTOFF);
  assert.equal(originalProductionDate(moved,[],'2026-12-15'),DEFAULT_CUTOFF);
  assert.equal(originalProductionDate({cookDate:DEFAULT_CUTOFF}),DEFAULT_CUTOFF);
});
