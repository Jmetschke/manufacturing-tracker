window.ProductionRateReview=(()=>{
  const el=(tag,text,cls)=>{const node=document.createElement(tag);if(text!=null)node.textContent=text;if(cls)node.className=cls;return node;};
  const number=value=>value==null?'Unavailable':new Intl.NumberFormat(undefined,{maximumFractionDigits:4}).format(value);
  const names={local_manual:'Local manual',mapped_historical_estimate:'Mapped Historical Estimate',local_historical_task:'Local historical measurement',local_completed_batch:'Local completed-batch measurement',imported_ghost:'Imported reference',remote_manual_fallback:'Borrowed manual',remote_measured_fallback:'Borrowed measured',accepted_remote_replacement:'Accepted remote replacement'};
  const describe=rate=>rate?.value!=null?number(rate.value)+' seconds · '+(names[rate.source]||rate.source)+' · '+rate.origin:'No usable rate';
  async function api(path='',body){
    const response=await adminFetch('/admin/production-rate-review'+path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
    const data=await response.json().catch(()=>null);if(!response.ok||!data)throw Error(data?.message||'Average review unavailable.');return data;
  }
  function mount(panel){
    const section=el('details',null,'requirements-card'),heading=el('summary','Average Review'),status=el('p'),content=el('div');
    status.setAttribute('role','status');section.append(heading,status,content);panel.append(section);
    let generation=0,reviewerName='';
    function button(label,handler){const control=el('button',label);control.type='button';control.onclick=async()=>{
      control.disabled=true;try{await handler();}catch(error){status.textContent=error.message;}finally{control.disabled=false;}
    };return control;}
    async function load(){
      const request=++generation;const data=await api();if(request!==generation)return;
      heading.textContent='Average Review ('+data.pending+' pending)';status.textContent='';content.replaceChildren();
      content.append(el('p',data.enabled?'Exchange enabled':'Exchange disabled'),el('p',data.cache?'Remote cache '+data.cache.retrievedAt+' · '+(data.cache.fresh?'Current':'Expired'):'Remote aggregates have not been retrieved.'));
      content.append(button('Refresh Average Review',load));
      const reviewerLabel=el('label','Reviewing administrator'),reviewer=el('input');
      reviewer.type='text';reviewer.maxLength=120;reviewer.value=reviewerName;
      reviewer.setAttribute('aria-label','Reviewing administrator');reviewer.oninput=()=>{reviewerName=reviewer.value;};
      reviewerLabel.append(reviewer);if(data.enabled||data.entries.some(row=>row.accepted))content.append(reviewerLabel);
      async function decide(row,action){
        if(!reviewerName.trim())throw Error('Enter the reviewing administrator name.');
        const token=action==='restore'?row.restoreToken:row.proposal.token;
        if(['accept','restore'].includes(action)&&!confirm(action==='accept'?'Accept this individual measured average?':'Return this requirement to its local rate resolution?'))return;
        await api('/decision',{action,localKey:row.localKey,token,reviewer:reviewerName,requestId:window.newProductionRequestId()});await load();
      }
      for(const row of data.entries.filter(row=>data.enabled||row.accepted)){
        const card=el('article',null,'requirements-card'),proposal=row.proposal,remote=proposal?.proposed;
        card.append(el('h4',[row.product,row.requirement,row.task&&row.task!==row.requirement?row.task:null].filter(Boolean).join(' · ')),
          el('p',row.identity.basis+' · '+row.identity.unit),el('p','Effective average: '+describe(row.effective)));
        if(row.effective?.sample){const sample=row.effective.sample;card.append(el('p','Verified batches '+number(sample.batchCount)+' · Direct '+(sample.directBatchCount??'Unknown')+' · Allocated '+(sample.allocatedBatchCount??'Unknown')+' · Manual '+(sample.manualBatchCount??'Unknown')));}
        if(row.accepted)card.append(el('p','Original local average: '+describe(row.original)),button(row.original?.source==='local_manual'?'Restore Local Manual Average':'Release Approved Replacement',()=>decide(row,'restore')));
        if(remote&&data.enabled){
          const delta=remote.value-proposal.current.value;
          card.append(el('p','Current: '+describe(proposal.current)),el('p','Proposed: '+describe(remote)),
            el('p','Completed batches: '+number(remote.sample.batchCount)+' · Measured quantity: '+number(remote.sample.quantity)),
            el('p','Evidence batches · Direct '+(remote.sample.directBatchCount??'Unknown')+' · Allocated '+(remote.sample.allocatedBatchCount??'Unknown')+' · Manual '+(remote.sample.manualBatchCount??'Unknown')),
            el('p','Sample dates: '+remote.sample.first+' to '+remote.sample.last+' · Calculated '+remote.calculatedAt),
            el('p','Difference: '+number(delta)+' seconds ('+number(delta/proposal.current.value*100)+'%)'));
          if(proposal.deferred)card.append(el('p','Deferred for later review'));
          const controls=el('div',null,'readiness-controls');controls.append(button('Accept Measured Average',()=>decide(row,'accept')),
            button(row.original?.source==='local_manual'?'Retain Local Manual Average':'Retain Current Average',()=>decide(row,'retain')),button('Decide Later',()=>decide(row,'defer')));card.append(controls);
        }
        content.append(card);
      }
      if(!data.pending)content.append(el('p','No pending replacement reviews.'));
      const history=el('details');history.append(el('summary','Average Decision History'));
      for(const event of [...data.history].reverse()){
        const evidence=event.evidence;history.append(el('p',[event.recorded_at,event.actor,event.action,evidence.product,evidence.requirement,
          'Original '+describe(evidence.original),'Proposed '+describe(evidence.proposed),'Result '+describe(evidence.effective)].join(' · ')));
      }
      content.append(history);
    }
    section.addEventListener('toggle',()=>{if(section.open)load().catch(error=>{status.textContent=error.message;});});
    // Load the count when the workspace becomes visible, without polling a peer.
    const observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting)){observer.disconnect();load().catch(error=>{status.textContent=error.message;});}});
    observer.observe(section);
  }
  return {mount};
})();
