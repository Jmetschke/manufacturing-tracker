const {uuid}=require('./production-identity');
const {fail,text}=require('./production-requirement-config');
const {fingerprint,norm,buildCatalog}=require('./production-rate-catalog');
const {rateIdentity}=require('./production-rate-resolution');

const kinds=['product','task','requirement'];
const pairKey=(kind,local,remote)=>kind+':'+fingerprint([kind,[local,remote].sort()]);
const currentSQL=`SELECT m.* FROM production_rate_match_events m WHERE revision=(
  SELECT MAX(r.revision) FROM production_rate_match_events r WHERE r.match_id=m.match_id)`;
const currentConfirmed=(rows,kind,local,remote)=>rows.find(row=>row.kind===kind&&row.status==='confirmed'&&row.local_key===local&&row.remote_key===remote);
const byKey=catalog=>new Map((catalog?.entries||[]).map(row=>[row.key,row]));

function currentPair(rows,kind,local,remote,localEntries,peerEntries) {
  const row=currentConfirmed(rows,kind,local,remote);
  if(!row)return null;
  const a=localEntries.get(local),b=peerEntries.get(remote);
  return a?.revision===row.local_revision&&b?.revision===row.remote_revision?row:null;
}
function compatibility(local,remote,rows,localEntries,peerEntries) {
  if(!local||!remote||local.kind!==remote.kind)return 'Choose equivalent catalog entity types.';
  if(local.kind==='product'&&local.brand&&remote.brand&&norm(local.brand)!==norm(remote.brand))return 'Production brands differ.';
  if(local.kind!=='requirement')return null;
  if(!currentPair(rows,'product',local.productKey,remote.productKey,localEntries,peerEntries))return 'Confirm the product equivalence first.';
  if((local.taskKey||remote.taskKey)&&!currentPair(rows,'task',local.taskKey,remote.taskKey,localEntries,peerEntries))return 'Confirm the timing task equivalence first.';
  const a=local.contract,b=remote.contract;
  if(Boolean(a?.standardProcess)!==Boolean(b?.standardProcess)||a?.standardProcess&&fingerprint(a.standardProcess)!==fingerprint(b.standardProcess))return 'Standardized process identity or measurement methodology differs.';
  if(!a?.ready||!b?.ready)return 'Both requirements need confirmed process, quantity and conversion definitions.';
  if(a.basis!==b.basis||a.unit!==b.unit||a.method!==b.method)return 'Measurement units or labor calculation methods differ.';
  if(fingerprint(a.batchSize)!==fingerprint(b.batchSize))return 'Standard batch sizes or bases differ.';
  if(a.processFingerprint!==b.processFingerprint)return 'Manufacturing scope or quantity conversions differ.';
  return null;
}

function suggestions(localCatalog,peerCatalog) {
  const peer=peerCatalog?.entries||[], result=[];
  for(const local of localCatalog.entries){
    const names=new Set([local.name,...local.aliases].map(norm).filter(Boolean));
    for(const remote of peer){
      if(local.kind!==remote.kind||(local.brand&&remote.brand&&norm(local.brand)!==norm(remote.brand)))continue;
      const shared=[remote.name,...remote.aliases].map(norm).filter(name=>name&&names.has(name));
      if(shared.length)result.push({kind:local.kind,localKey:local.key,remoteKey:remote.key,
        reason:'Catalog name or alternate identifier matches'});
    }
  }
  return result;
}

function confirmedRateMappings(localCatalog,peerCatalog,rows) {
  const local=byKey(localCatalog),peer=byKey(peerCatalog),mappings=[];
  function fullProcessCompatible(a,b){
    return a?.contract?.ready&&b?.contract?.ready&&a.contract.processFingerprint===b.contract.processFingerprint&&
      a.requirements.length===b.requirements.length&&a.requirements.every((id,index)=>{
        const match=currentPair(rows,'requirement',id,b.requirements[index],local,peer);
        return match&&!compatibility(local.get(id),peer.get(b.requirements[index]),rows,local,peer);
      });
  }
  for(const row of rows){
    const a=local.get(row.local_key), b=peer.get(row.remote_key);
    if(!currentPair(rows,row.kind,row.local_key,row.remote_key,local,peer)||compatibility(a,b,rows,local,peer))continue;
    if(row.kind==='requirement'){
      const product=currentPair(rows,'product',a.productKey,b.productKey,local,peer);
      const task=a.taskKey&&currentPair(rows,'task',a.taskKey,b.taskKey,local,peer);
      const identity=rateIdentity({productKey:product.match_id,taskKey:task?.match_id||row.match_id,
        processScope:fingerprint([row.match_id,a.contract.processFingerprint]),basis:a.contract.basis,
        unit:a.contract.unit,batchSize:a.contract.batchSize});
      if(identity)mappings.push({identity,localKey:a.key,kind:row.kind,
        measurementEligible:fullProcessCompatible(local.get(a.productKey),peer.get(b.productKey))});
    }
    if(row.kind==='product'&&fullProcessCompatible(a,b)){
      for(const basis of ['per-unit','per-batch']){
        const identity=rateIdentity({productKey:row.match_id,taskKey:null,
          processScope:fingerprint([row.match_id,a.contract.processFingerprint]),basis,unit:a.contract.unit,batchSize:a.contract.batchSize});
        if(identity)mappings.push({identity,localKey:a.key,kind:row.kind,measurementEligible:true});
      }
    }
  }
  return mappings;
}

function createRateMatching({location,allSql,getSql,runSql,withTransaction,clock=()=>new Date()}) {
  async function initialize() {
    await runSql(`CREATE TABLE IF NOT EXISTS production_rate_match_events(
      match_id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL,
      local_key TEXT NOT NULL, remote_key TEXT NOT NULL, local_revision TEXT NOT NULL, remote_revision TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('confirmed','rejected','inactive')), reason TEXT NOT NULL,
      recorded_at TEXT NOT NULL, actor TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
      evidence_json TEXT NOT NULL, PRIMARY KEY(match_id,revision))`);
    await runSql('CREATE INDEX IF NOT EXISTS production_rate_match_entity ON production_rate_match_events(kind,local_key,remote_key)');
    for(const operation of ['UPDATE','DELETE'])await runSql(`CREATE TRIGGER IF NOT EXISTS production_rate_match_no_${operation.toLowerCase()}
      BEFORE ${operation} ON production_rate_match_events BEGIN SELECT RAISE(ABORT,'Matching history is retained'); END`);
    await runSql(`CREATE TABLE IF NOT EXISTS production_rate_peer_cache(
      kind TEXT PRIMARY KEY CHECK(kind IN ('catalog','rates')), location TEXT NOT NULL, retrieved_at TEXT NOT NULL, payload TEXT NOT NULL)`);
  }
  const catalog=tx=>buildCatalog({location,allSql,clock,tx});
  const current=tx=>allSql(currentSQL+' ORDER BY kind,local_key,remote_key',[],tx);
  const peerLocation=location==='IL'?'NY':location==='NY'?'IL':null;
  const fresh=row=>Boolean(row&&Date.parse(row.retrieved_at)<=clock().getTime()&&clock().getTime()-Date.parse(row.retrieved_at)<86400000);
  async function cache(kind,tx) {
    const row=await getSql('SELECT * FROM production_rate_peer_cache WHERE kind=? AND location=?',[kind,peerLocation],tx);
    return row?{...row,payload:JSON.parse(row.payload),fresh:fresh(row)}:null;
  }
  async function storeCache(kind,payload) {
    await runSql(`INSERT INTO production_rate_peer_cache VALUES (?,?,?,?)
      ON CONFLICT(kind) DO UPDATE SET location=excluded.location,retrieved_at=excluded.retrieved_at,payload=excluded.payload`,
    [kind,peerLocation,clock().toISOString(),JSON.stringify(payload)]);
  }
  async function view() {
    const [local,remote,rates,rows]=await Promise.all([catalog(),cache('catalog'),cache('rates'),current()]);
    const peer=remote?.payload||null;
    const a=byKey(local.catalog),b=byKey(peer);
    return {local:local.catalog,peer,cache:{catalog:remote?{retrievedAt:remote.retrieved_at,fresh:remote.fresh}:null,
      rates:rates?{retrievedAt:rates.retrieved_at,fresh:rates.fresh,count:rates.payload.rates.length}:null},
      suggestions:suggestions(local.catalog,peer),matches:rows.map(row=>{const {request_hash,...visible}=row;
        return {...visible,evidence:JSON.parse(row.evidence_json),
          compatible:!compatibility(a.get(row.local_key),b.get(row.remote_key),rows,a,b)&&
            a.get(row.local_key)?.revision===row.local_revision&&b.get(row.remote_key)?.revision===row.remote_revision};
      }),peerLocation};
  }
  async function review(body) {
    if(!peerLocation||!uuid(body.requestId)||!['confirm','reject','deactivate','correct'].includes(body.action)||
      !kinds.includes(body.kind))throw fail('Choose an individual matching decision.');
    const reason=text(body.reason,1000);
    if(!reason)throw fail('Enter a matching review reason.');
    const id=pairKey(body.kind,body.localKey,body.remoteKey),requestHash=fingerprint(body);
    return withTransaction(async tx=>{
      const replay=await getSql('SELECT * FROM production_rate_match_events WHERE request_id=?',[body.requestId],tx);
      if(replay){if(replay.request_hash!==requestHash)throw fail('Request already used for another decision.',409);return {id:replay.match_id,revision:replay.revision};}
      const rows=await current(tx),prior=rows.find(row=>row.match_id===id);
      if((prior?.revision??0)!==body.revision)throw fail('Match changed. Reload before reviewing.',409);
      const now=clock().toISOString();
      async function append(match,suffix=''){
        await runSql('INSERT INTO production_rate_match_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          [match.match_id,match.revision,match.kind,match.local_key,match.remote_key,match.local_revision,match.remote_revision,
            match.status,reason,now,'admin',body.requestId+suffix,requestHash,match.evidence_json],tx);
      }
      if(body.action==='deactivate'){
        if(!prior||prior.status==='inactive')throw fail('Choose an existing active or rejected relationship.');
        await append({...prior,status:'inactive',revision:prior.revision+1});
        return {id,revision:prior.revision+1};
      }
      const local=(await catalog(tx)).catalog,remote=await cache('catalog',tx);
      if(!remote?.fresh)throw fail('Refresh the peer catalog before reviewing a match.',409);
      const a=byKey(local),b=byKey(remote.payload),left=a.get(body.localKey),right=b.get(body.remoteKey);
      if(!left||!right||left.kind!==body.kind||right.kind!==body.kind||
          left.revision!==body.localRevision||right.revision!==body.remoteRevision)throw fail('Catalog evidence changed. Review the current entities.',409);
      const decision=body.action==='reject'?'rejected':'confirmed';
      let replace=null;
      if(body.action==='correct'){
        replace=rows.find(row=>row.match_id===body.replaceId&&row.kind===body.kind&&row.local_key===body.localKey&&row.status==='confirmed');
        if(!replace||replace.match_id===id||replace.revision!==body.replaceRevision)throw fail('Select the current relationship to correct.',409);
      }
      if(decision==='confirmed'){
        const issue=compatibility(left,right,rows,a,b);
        if(issue)throw fail(issue);
        if(rows.some(row=>row.kind===body.kind&&row.status==='confirmed'&&row.match_id!==id&&row.match_id!==replace?.match_id&&
          (row.local_key===body.localKey||row.remote_key===body.remoteKey)))throw fail('A confirmed relationship already uses one of these entities. Correct or deactivate it first.',409);
      }
      if(replace)await append({...replace,status:'inactive',revision:replace.revision+1},':replaced');
      await append({match_id:id,revision:(prior?.revision??0)+1,kind:body.kind,local_key:left.key,remote_key:right.key,
        local_revision:left.revision,remote_revision:right.revision,status:decision,
        evidence_json:JSON.stringify({local:left,remote:right,previous:replace?.match_id??null})});
      return {id,revision:(prior?.revision??0)+1};
    });
  }
  const history=id=>allSql('SELECT match_id,revision,kind,status,reason,actor,recorded_at,evidence_json FROM production_rate_match_events WHERE match_id=? ORDER BY revision',[id]);
  return {initialize,catalog,current,cache,storeCache,view,review,history,peerLocation};
}

module.exports={createRateMatching,confirmedRateMappings,compatibility,pairKey,suggestions};
