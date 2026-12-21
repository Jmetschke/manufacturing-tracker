window.ProductionRateMatches = (() => {
  const root='/admin/production-rate-matches';
  const el=(tag,text,cls)=>{const node=document.createElement(tag);if(text!=null)node.textContent=text;if(cls)node.className=cls;return node;};
  async function api(path='',body){
    const response=await adminFetch(root+path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
    const data=await response.json().catch(()=>null);
    if(!response.ok||!data)throw new Error(data?.message||'Rate matching is unavailable.');
    return data;
  }
  function field(parent,title,tag='select'){
    const label=el('label',title),input=el(tag);
    input.setAttribute('aria-label',title);label.append(input);parent.append(label);return input;
  }
  function button(label,action,message){
    const control=el('button',label);control.type='button';
    control.onclick=async()=>{control.disabled=true;try{await action();}catch(error){message.textContent=error.message;}finally{control.disabled=false;}};
    return control;
  }
  function summary(entry,lookup){
    const parent=lookup.get(entry.productKey);
    return [entry.name,entry.brand,parent?.name].filter(Boolean).join(' · ');
  }
  function contract(entry){
    const c=entry.contract;
    return c?[c.ready?'Reviewed measurement definition':'Incomplete measurement definition',c.method,c.unit,c.basis,
      c.batchSize?.quantity!=null?'Standard batch '+c.batchSize.quantity+' '+(c.batchSize.unit||''):null,c.phase].filter(Boolean).join(' · '):'Identity matching';
  }
  function mount(panel){
    const section=el('details',null,'requirements-card');
    section.append(el('summary','Cross-location Product and Task Matching'));
    const controls=el('div',null,'readiness-controls'),message=el('p'),content=el('div');
    message.setAttribute('role','status');
    section.append(controls,message,content);panel.append(section);
    let data,revision=0;
    async function load(){
      const token=++revision;
      message.textContent='Loading equivalence records…';
      const value=await api();
      if(token!==revision)return;
      data=value;render();message.textContent='';
    }
    controls.append(button('Refresh Matching Records',load,message),
      button('Refresh Peer Catalog',async()=>{await api('/refresh',{kind:'catalog'});await load();},message),
      button('Refresh Remote Aggregates',async()=>{await api('/refresh',{kind:'rates'});await load();},message));
    function render(){
      const local=new Map(data.local.entries.map(row=>[row.key,row]));
      const peer=new Map((data.peer?.entries||[]).map(row=>[row.key,row]));
      controls.querySelectorAll('button').forEach((control,index)=>{if(index)control.disabled=!data.exchange.enabled;});
      content.replaceChildren(el('p',data.local.location+' · Peer '+(data.peerLocation||'unconfigured')+
        ' · '+(data.exchange.enabled?'Exchange enabled':'Exchange disabled')+(data.exchange.error?' · '+data.exchange.error:'')));
      content.append(el('p','Peer catalog: '+(data.cache.catalog?data.cache.catalog.retrievedAt+(data.cache.catalog.fresh?'':' · stale'):'Not retrieved')+
        ' · Eligible cached aggregates: '+data.eligibleCachedRates));
      const fields=el('div',null,'requirements-grid');
      const kind=field(fields,'Relationship type');
      for(const value of ['product','task','requirement'])kind.add(new Option(value,value));
      const search=field(fields,'Search catalog identities','input');search.type='search';
      const localSelect=field(fields,'Local entity'),remoteSelect=field(fields,'Peer entity');
      const reason=field(fields,'Individual review reason','textarea');
      const comparison=el('div'),actions=el('div',null,'readiness-controls');
      if(data.exchange.enabled)content.append(fields,comparison,actions);
      const selected=()=>({a:local.get(localSelect.value),b:peer.get(remoteSelect.value)});
      function populate(){
        const term=search.value.trim().toLowerCase();
        const localOptions=data.local.entries.filter(row=>row.kind===kind.value&&
          [row.name,...row.aliases,local.get(row.productKey)?.name||''].some(value=>value.toLowerCase().includes(term)));
        localSelect.replaceChildren(new Option('Choose local entity',''),...localOptions.map(row=>new Option(summary(row,local),row.key)));
        populatePeer();
      }
      function populatePeer(){
        const suggested=new Set(data.suggestions.filter(row=>row.localKey===localSelect.value).map(row=>row.remoteKey));
        const candidates=[...peer.values()].filter(row=>row.kind===kind.value).sort((a,b)=>Number(suggested.has(b.key))-Number(suggested.has(a.key))||a.name.localeCompare(b.name));
        remoteSelect.replaceChildren(new Option('Choose peer entity',''),...candidates.map(row=>new Option(
          (suggested.has(row.key)?'Suggested · ':'')+summary(row,peer),row.key)));
        compare();
      }
      function compare(){
        const {a,b}=selected();
        comparison.replaceChildren();
        for(const [name,entry] of [['Local',a],['Peer',b]])if(entry){
          comparison.append(el('p',name+' · '+summary(entry,name==='Local'?local:peer)),el('p',contract(entry)));
        }
        if(a&&b&&a.kind==='requirement'&&a.contract?.processFingerprint!==b.contract?.processFingerprint)comparison.append(el('p','Process or conversion definitions differ.'));
      }
      async function decide(action,corrected){
        const {a,b}=selected();
        if(!a||!b)throw new Error('Choose both entities.');
        const previous=data.matches.find(row=>row.kind===a.kind&&row.local_key===a.key&&row.remote_key===b.key);
        if(!reason.value.trim())throw new Error('Enter an individual review reason.');
        const body={action,kind:a.kind,localKey:a.key,remoteKey:b.key,localRevision:a.revision,remoteRevision:b.revision,
          revision:previous?.revision||0,reason:reason.value,requestId:window.newProductionRequestId(),
          ...(corrected?{replaceId:corrected.match_id,replaceRevision:corrected.revision}:{})};
        await api('/review',body);await load();
      }
      actions.append(button('Confirm Match',()=>decide('confirm'),message),button('Reject Match',()=>decide('reject'),message),
        button('Correct Existing Match',()=>{
          const {a}=selected();
          const prior=data.matches.find(row=>row.local_key===a?.key&&row.status==='confirmed');
          if(!prior)throw new Error('Choose a local entity with a confirmed match and a different peer entity.');
          if(!confirm('Deactivate the previous relationship and review the selected replacement?'))return;
          return decide('correct',prior);
        },message));
      kind.onchange=search.oninput=populate;localSelect.onchange=populatePeer;remoteSelect.onchange=compare;populate();
      const history=el('section');history.append(el('h4','Matching Relationships'));
      for(const match of data.matches){
        const entry=el('article',null,'requirements-card');
        const evidence=match.evidence;
        entry.append(el('strong',match.kind+' · '+match.status+(match.compatible?'':' · review needed')),el('p',
          (evidence.local?.name||match.local_key)+' ↔ '+(evidence.remote?.name||match.remote_key)),
          el('p','Reviewed '+match.recorded_at+' · '+match.reason));
        if(match.status!=='inactive')entry.append(button('Deactivate Relationship',async()=>{
          const value=prompt('Reason for deactivation');if(value===null)return;
          await api('/review',{action:'deactivate',kind:match.kind,localKey:match.local_key,remoteKey:match.remote_key,
            revision:match.revision,reason:value,requestId:window.newProductionRequestId()});await load();
        },message));
        const audit=el('details');audit.append(el('summary','Matching History'));
        audit.addEventListener('toggle',async()=>{
          if(!audit.open||audit.children.length>1)return;
          try{for(const row of await api('/history/'+encodeURIComponent(match.match_id)))audit.append(el('p',
            'Revision '+row.revision+' · '+row.status+' · '+row.recorded_at+' · '+row.actor+' · '+row.reason));}
          catch(error){message.textContent=error.message;}
        });
        entry.append(audit);history.append(entry);
      }
      if(!data.matches.length)history.append(el('p','No reviewed relationships.'));
      content.append(history);
    }
    section.addEventListener('toggle',()=>{if(section.open&&!data)load().catch(error=>{message.textContent=error.message;});});
  }
  return {mount};
})();
