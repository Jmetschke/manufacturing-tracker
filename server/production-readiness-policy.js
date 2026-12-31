const { randomUUID }=require('node:crypto');
const {date,fail}=require('./production-requirement-config');
const DEFAULT_CUTOFF='2026-12-15';
function originalProductionDate(batch,history=[],originalSnapshot=null){return history.find(row=>row.status==='done')?.source||originalSnapshot||batch.cookDate;}
function create({allSql,getSql,runSql,withTransaction,clock=()=>new Date()}){
  async function initialize(){
    await runSql('CREATE TABLE IF NOT EXISTS production_readiness_policy_events(id TEXT PRIMARY KEY, cutoff TEXT NOT NULL, recorded_at TEXT NOT NULL, actor TEXT NOT NULL)');
    for(const action of ['UPDATE','DELETE'])await runSql(`CREATE TRIGGER IF NOT EXISTS production_readiness_policy_no_${action.toLowerCase()} BEFORE ${action} ON production_readiness_policy_events BEGIN SELECT RAISE(ABORT,'Readiness policy history is immutable'); END`);
  }
  async function current(tx){return await getSql('SELECT * FROM production_readiness_policy_events ORDER BY recorded_at DESC,rowid DESC LIMIT 1',[],tx)||{id:null,cutoff:DEFAULT_CUTOFF,recorded_at:null,actor:null};}
  async function save(body){const cutoff=date(body.cutoff,false);return withTransaction(async tx=>{const prior=await current(tx);if(body.expectedId!==prior.id)throw fail('Readiness settings changed. Refresh and review.',409);if(cutoff===prior.cutoff)return prior;const row={id:randomUUID(),cutoff,recorded_at:clock().toISOString(),actor:'administrator'};await runSql('INSERT INTO production_readiness_policy_events VALUES (?,?,?,?)',Object.values(row),tx);return row;});}
  const history=()=>allSql('SELECT * FROM production_readiness_policy_events ORDER BY recorded_at DESC,rowid DESC');
  return {initialize,current,save,history};
}
module.exports={create,DEFAULT_CUTOFF,originalProductionDate};
