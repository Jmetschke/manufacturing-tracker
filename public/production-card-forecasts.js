window.ProductionCardForecasts = (() => {
  const root = '/admin/card-forecasts';
  const savedRoot = '/admin/production-forecasts';
  const configured = new WeakMap();
  let visible, pending = [], returnBatch, retryPending = false;
  const node = (tag,value,className) => {
    const element = document.createElement(tag);
    if (value != null) element.textContent = value;
    if (className) element.className = className;
    return element;
  };
  const number = value => value == null ? 'Unknown' : Number(value).toLocaleString(undefined,{maximumFractionDigits:3});
  const hours = value => value == null ? 'Unknown' : number(value / 3600) + ' person-hours';
  const day = (iso,offset) => new Date(Date.parse(iso) + offset * 86400000).toISOString().slice(0,10);
  async function request(path,body) {
    const response = await adminFetch(path, body ? {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)
    } : { cache:'no-store',signal:AbortSignal.timeout(20000) });
    const data = await response.json().catch(() => null);
    if (!response.ok || data == null) throw new Error(data?.message || 'Forecast request failed.');
    return data;
  }
  function action(label,run,output) {
    const button = node('button',label);
    button.type = 'button';
    button.onclick = async event => {
      event.stopPropagation();
      button.disabled = true;
      try { await run(); }
      catch(error) { output.textContent = error.message; }
      finally { button.disabled = false; }
    };
    return button;
  }
  function field(parent,label,type,values) {
    const wrap = node('label',label);
    const input = node(values ? 'select' : 'input');
    input.setAttribute('aria-label',label);
    if (values) for (const [value,name] of values) input.add(new Option(name,value));
    else { input.type = type; if (type === 'number') { input.min = 1; input.step = 1; } }
    wrap.append(input);
    parent.append(wrap);
    return input;
  }
  function disclosure(label) {
    const details = node('details',null,'card-forecast');
    details.append(node('summary',label));
    details.addEventListener('click',event => event.stopPropagation());
    details.addEventListener('keydown',event => event.stopPropagation());
    return details;
  }
  const notices = messages => {
    const list = node('ul');
    for (const message of messages) list.append(node('li',message));
    return list;
  };
  function summary(card) {
    if (!card || card.conflict || !card.itemId) return 'Batch or product mapping unresolved';
    if(card.activeEstimate?.knownLaborSeconds!=null)return (card.activeEstimate.totalLaborSeconds==null?'Active partial · Known '+hours(card.activeEstimate.knownLaborSeconds):'Active estimate · '+hours(card.activeEstimate.totalLaborSeconds))+(card.stale?' · Saved forecast needs review':'');
    if (card.stale) return card.legacyTimingRetired?'Legacy timing retired · Saved forecast needs review':'Saved forecast needs review';
    if (!card.estimate) return card.profileAvailable ? 'Forecast not yet created' : 'No published production profile';
    const forecast = card.estimate;
    return (forecast.totalLaborSeconds == null ? 'Incomplete · Known ' + hours(forecast.knownLaborSeconds) + ' · Unknown labor' :
      'Complete · ' + hours(forecast.totalLaborSeconds)) + ' · Profile v' + forecast.version;
  }
  function phases(rows) {
    return notices(rows.map(row => row.phase + ' · ' + hours(row.totalLaborSeconds ?? row.knownLaborSeconds) +
      (row.totalLaborSeconds == null ? ' · Incomplete' : '')));
  }
  function estimateView(value,itemId,batch) {
    const section = node('div');
    section.append(node('p',value.totalLaborSeconds == null
      ? 'Known subtotal · ' + hours(value.knownLaborSeconds) + ' · Additional labor unknown'
      : 'Estimated total · ' + hours(value.totalLaborSeconds)),phases(value.processTotals||value.phaseTotals));
    if (value.warnings.length) section.append(notices(value.warnings));
    for (const row of value.rows) {
      const detail = disclosure(row.name + ' · ' + row.phase + ' · ' + hours(row.laborSeconds));
      detail.append(ProductionRequirements.estimateDetails(row));
      if (row.fixedLaborSeconds != null) detail.append(node('p','Fixed labor · ' + hours(row.fixedLaborSeconds) + ' · Variable labor · ' + hours(row.variableLaborSeconds)));
      if (row.appliedConversions) detail.append(notices(Object.entries(row.appliedConversions).filter(([,rule]) => rule)
        .map(([key,rule]) => key + ' conversion · ' + rule.method + ' · factor ' + number(rule.factor) + ' · ' + rule.rounding)));
      if (row.approvedRate) detail.append(ProductionRequirements.sample(row.approvedRate));
      if (row.issues.length && itemId) detail.append(action('Review requirement and historical rate candidates',() => {
        returnBatch = batch;
        showAdminTab('productionRequirements',{ itemId,taskId:row.taskId });
      },detail));
      section.append(detail);
    }
    return section;
  }

  function workload(value) {
    const box = disclosure('Labor Generated by Scheduled Cooks · ' + value.batches + ' batches · Known ' + hours(value.knownLaborSeconds));
    box.append(node('p','Manufacturing work generated by these cooks. Downstream work can occur on other dates. Legacy planned task hours are shown separately.'),
      node('p','Known labor · ' + hours(value.knownLaborSeconds)),
      notices(value.phases.map(phase => phase.phase + ' · ' + hours(phase.knownLaborSeconds) + (phase.partial ? ' · Unknown labor possible' : ''))),
      node('p',value.incomplete + ' incomplete · ' + value.without + ' without a forecast · ' + value.stale + ' stale'));
    return box;
  }
  function decorate(container,data) {
    for (const status of container.querySelectorAll('[data-forecast-chip]')) {
      const card = data.cards[status.dataset.forecastChip];
      status.textContent = summary(card);
      const estimate=card?.activeEstimate||(!card?.stale?card?.estimate:null);
      if (estimate) {
        for (const row of estimate.processTotals||estimate.phaseTotals) status.append(node('span',row.phase + ' · ' +
          hours(row.totalLaborSeconds ?? row.knownLaborSeconds) + (row.totalLaborSeconds == null ? ' · Incomplete' : '')));
      }
    }
    for (const place of container.querySelectorAll('[data-generated-date],[data-generated-week]')) {
      const value = place.dataset.generatedDate ? data.dates[place.dataset.generatedDate] : data.weeks[place.dataset.generatedWeek];
      place.replaceChildren(...(value ? [workload(value)] : []));
    }
  }
  function calendar(container,from,sequence) {
    const key = from + ':' + sequence;
    if (visible?.key !== key) {
      const load = request(root + '/range?' + new URLSearchParams({from,to:day(from,41)}));
      visible = {key,load};
    }
    const selected = visible;
    selected.load.then(data => {
      if (visible !== selected) return;
      decorate(container,data);
    }).catch(() => {
      if (visible !== selected) return;
      for (const place of container.querySelectorAll('[data-forecast-chip],[data-generated-date],[data-generated-week]')) {
        place.textContent = 'Forecast retrieval failed. Refresh the Calendar tab to try again.';
      }
    });
  }
  function chip(parent,batch) {
    const label = node('span',batch.batch_id ? 'Loading labor forecast…' : 'Forecast requires a permanent batch ID','forecast-chip');
    if (batch.batch_id) label.dataset.forecastChip = batch.batch_id;
    parent.append(label);
  }
  async function cards(container) {
    const markers = [...container.querySelectorAll('[data-forecast-chip]')];
    const ids = [...new Set(markers.map(marker => marker.dataset.forecastChip))];
    if (!ids.length) return;
    try {
      const batches = [];
      for (let index = 0; index < ids.length; index += 200) batches.push(request(root + '/summaries',{ids:ids.slice(index,index + 200)}));
      const data = Object.assign({},...await Promise.all(batches));
      if (!markers.some(marker => container.contains(marker))) return;
      decorate(container,{cards:data,dates:{},weeks:{}});
    } catch {
      for (const marker of markers) if (container.contains(marker)) marker.textContent = 'Forecast retrieval failed.';
    }
  }

  function controls(parent, options, existing, getQuantity, onConfigured, actualBatch, workOutput) {
    if (!options.item || !options.versions.length) {
      parent.append(node('p',options.item ? 'No published production profile' : 'Product mapping is unresolved.'));
      return;
    }
    const form = node('div',null,'requirements-grid'), fields = node('div'), result = node('div');
    const applicable = options.versions.filter(version => !actualBatch?.date || version.effectiveDate <= actualBatch.date);
    const suggestion = applicable.length === 1 ? applicable[0] : null;
    const selected = field(form,'Published forecast profile','select',[
      ['','Choose a published version'],...options.versions.map(row => [row.id,'Profile v' + row.version + ' · ' + row.effectiveDate +
        (!existing && suggestion?.id === row.id ? ' · Suggested' : '')])]);
    selected.value = existing ? existing.profile_version_id : suggestion?.id || '';
    const basis = field(form,'Confirm profile version and scheduled quantity basis','checkbox');
    const purpose = field(form,'Forecast purpose','text');
    purpose.value = existing ? 'Revised schedule forecast' : 'Original schedule forecast';
    let decision = () => ({apply:[],skip:[],occurrences:{}});
    let selectedVersion,reviewedRates=null;
    const refresh = () => {
      basis.checked = false;
      reviewedRates=null;
      onConfigured(null);
      selectedVersion = options.versions.find(row => row.id === selected.value);
      fields.replaceChildren();
      result.replaceChildren();
      if (!selectedVersion) {
        if (existing) fields.append(node('p','The saved version is no longer selectable. Choose a published version explicitly to revise it.'));
        return;
      }
      fields.append(node('p','Scheduled basis · ' + (selectedVersion.basis || 'Unconfirmed')));
      if (existing && existing.profile_version_id !== selectedVersion.id) fields.append(node('p','This revision will use a different profile version.'));
      const actions = new Map(), counts = new Map();
      const reuse = existing?.profile_version_id === selectedVersion.id ? existing.estimate : null;
      for (const requirement of selectedVersion.requirements) {
        if(requirement.rateProvenance)fields.append(node('p',requirement.name+' · '+(requirement.rateProvenance.label||requirement.rateProvenance.source.replaceAll('_',' '))));
        if (requirement.issues.length) fields.append(node('p',requirement.name + ' · ' + requirement.issues.join(' · ')));
        if (requirement.designation !== 'required') {
          const input = field(fields,requirement.name + (requirement.condition ? ' · ' + requirement.condition : '') +
            (requirement.alternative ? ' · ' + requirement.alternative : ''),'select',
          [['','Undecided'],['apply','Include'],['skip','Exclude']]);
          input.value = reuse?.apply?.includes(requirement.id) ? 'apply' : reuse?.skip?.includes(requirement.id) ? 'skip' : '';
          actions.set(requirement.id,input);
        }
        if (requirement.method === 'fixed-occurrence') {
          const input = field(fields,'Occurrences · ' + requirement.name,'number');
          input.value = reuse?.occurrences?.[requirement.id] ?? '';
          counts.set(requirement.id,input);
        }
      }
      decision = () => ({
        apply:[...actions].filter(([,input]) => input.value === 'apply').map(([id]) => id),
        skip:[...actions].filter(([,input]) => input.value === 'skip').map(([id]) => id),
        occurrences:Object.fromEntries([...counts].filter(([,input]) => input.value !== '').map(([id,input]) => [id,input.valueAsNumber]))
      });
    };
    const draft = () => {
      if (!basis.checked || !selectedVersion?.basis) throw new Error('Explicitly confirm the profile version and scheduled quantity basis.');
      if (!purpose.value.trim()) throw new Error('Enter a forecast purpose.');
      return { versionId:selectedVersion.id,basis:selectedVersion.basis,purpose:purpose.value.trim(),
        previousId:existing?.id ?? null,...decision(),rateResolutionRevision:reviewedRates?.key===JSON.stringify([selectedVersion.id,getQuantity(),decision()])?reviewedRates.revision:null };
    };
    form.addEventListener('input',() => { if (basis.checked) { try { onConfigured(draft()); } catch { onConfigured(null); } } else onConfigured(null); });
    fields.addEventListener('input',() => { if (basis.checked) { try { onConfigured(draft()); } catch { onConfigured(null); } } });
    selected.onchange = refresh;
    refresh();
    parent.append(form,fields,action('Calculate Current Forecast',async () => {
      const input = draft();
      const quantity=getQuantity(),choices={apply:input.apply,skip:input.skip,occurrences:input.occurrences};
      const data = await request(root + '/preview',{ ...input,label:actualBatch.label,batchId:actualBatch.id||undefined,batchQuantity:quantity });
      reviewedRates={key:JSON.stringify([input.versionId,quantity,choices]),revision:data.rateResolutionRevision};
      onConfigured(draft());
      result.replaceChildren(estimateView(data,options.item.id,actualBatch));
    },workOutput),result);
    return draft;
  }

  function navigation(parent,itemId,batch,output) {
    if (!itemId) return;
    parent.append(action('Production Requirements',() => {
      returnBatch = batch;
      showAdminTab('productionRequirements',{itemId});
    },output),action('Production Data Readiness',() => {
      returnBatch = batch;
      showAdminTab('productionReadiness');
      return ProductionReadiness.forProduct(batch.itemName || batch.label);
    },output));
  }
  function returnControl(parent) {
    if (!returnBatch?.id || !returnBatch.date) return;
    const target = returnBatch;
    const output = node('p');
    parent.append(action('Return to production batch',async () => {
      adminCalendarStartDate = startOfWeek(new Date(target.date + 'T12:00:00'));
      showAdminTab('calendar');
      // Load the day explicitly because the calendar may still be refreshing its range.
      const response = await adminFetch('/schedule?from=' + target.date + '&to=' + target.date);
      if (!response.ok) throw new Error('Could not reopen the calendar batch.');
      const rows = await response.json();
      const payload = parseSchedulePayload(rows[0]?.tasks || '');
      if(!openCalendarBatchById(target.date,payload,target.id))showMessage('The batch may have moved. Open it at its current calendar date.', 'error');
    },output),output);
  }
  async function batchSummary(batch) {
    if (!batch.batch_id) return null;
    const data=await request(root+'/batches/'+batch.batch_id);
    const latest=data.snapshots[0];
    const profile=data.versions.find(row=>row.id===batch.processPlan?.profileVersionId);
    let estimate=data.activeEstimate||(batch.processPlan?.profileVersionId?(latest&&!latest.reviewNeeded&&latest.profile_version_id===batch.processPlan.profileVersionId?latest.estimate:data.currentPreview):null);
    // A standardized calendar batch has an explicit published profile. Its
    // unsaved preview uses the same estimation engine as the batch editor.
    if(!estimate&&profile?.basis&&data.batch?.quantity>0){
      estimate=await request('/admin/production-requirements/versions/'+profile.id+'/forecast-preview',{
        batchId:data.batch.id,batchQuantity:data.batch.quantity,apply:[],skip:[]
      }).catch(()=>null);
    }
    return {unit:estimate?.scheduledBasis??profile?.basis??null,seconds:estimate?.totalLaborSeconds??null};
  }
  function append(parent,batch) {
    globalThis.ProductionProgress?.card(parent,batch);
    const pane = disclosure('Labor Forecast');
    parent.append(pane);
    if (!batch.batch_id) {
      pane.append(node('p','Forecast requires a permanent batch ID.'));
      return;
    }
    pane.dataset.detailForecast = batch.batch_id;
    const body = node('div'), message = node('p',null,'forecast-message');
    pane.append(body,message);
    const endpoint = root + '/batches/' + batch.batch_id;
    let loaded = false;
    async function render() {
      message.textContent = 'Loading labor forecast…';
      const data = await request(endpoint);
      message.textContent = '';
      body.replaceChildren();
      if (!data.batch) { body.append(node('p','Batch or product mapping unresolved')); return; }
      const latest = data.snapshots[0];
      const current = data.batch;
      const card = { itemId:current.itemId,estimate:latest?.estimate,activeEstimate:data.activeEstimate, stale:latest?.reviewNeeded,legacyTimingRetired:latest?.legacyTimingRetired,profileAvailable:data.versions.length > 0 };
      const paneLabel = summary(card);
      pane.querySelector('summary').textContent = 'Labor Forecast · ' + paneLabel;
      body.append(node('p','Scheduled quantity · ' + number(current.quantity) + ' · ' + current.date));
      if(data.activeEstimate){const currentEstimate=disclosure('Active planning estimate · '+hours(data.activeEstimate.totalLaborSeconds??data.activeEstimate.knownLaborSeconds));currentEstimate.append(phases(data.activeEstimate.processTotals||data.activeEstimate.phaseTotals));body.append(currentEstimate);}
      if(data.scheduledLabor?.length){const scheduled=disclosure('Scheduled process labor');for(const row of data.scheduledLabor)scheduled.append(node('p',row.name+' · '+(row.allocations.length?row.allocations.map(entry=>entry.date+' · '+hours(entry.seconds)).join(' | '):'Unscheduled')));body.append(scheduled);}
      if (!latest && !data.versions.length) body.append(node('p','No published production profile'));
      if (latest?.reviewNeeded) body.append(node('p',latest.legacyTimingRetired?'Legacy historical timing is retired from standardized planning. The saved forecast is retained for comparison; create a revised forecast.':'Scheduled quantity or product changed. The saved forecast is retained for comparison.'));
      if (data.currentPreview) {
        const preview = disclosure('Current unsaved preview · Profile v' + data.currentPreview.version);
        preview.append(estimateView(data.currentPreview,current.itemId,current));
        body.append(preview);
      }
      if (data.previewError) body.append(node('p','Current preview failed · ' + data.previewError));
      for (const entry of data.snapshots) {
        const label = entry.previous_id ? 'Revision ' + entry.revision : 'Original saved forecast';
        const details = disclosure(label + (entry === latest ? ' · Latest saved' : '') + ' · Profile v' + entry.estimate.version);
        details.append(node('p',entry.purpose + ' · ' + entry.created_at + ' · Saved quantity ' + number(entry.estimate.scheduledQuantity) + ' ' + entry.scheduledBasis),
          estimateView(entry.estimate,current.itemId,current));
        body.append(details);
      }
      const records = disclosure('Actual recorded production labor');
      records.addEventListener('toggle',async () => {
        if (!records.open || records.children.length > 1) return;
        const result = node('p','Loading actual labor…');
        records.append(result);
        try {
          const actual = await request(endpoint + '/actual');
          result.replaceWith(notices([
            'Finalized production labor · ' + hours(actual.finalized == null ? null : actual.finalized / 1000),
            'Open or paused sessions · ' + actual.open,
            'Unresolved corrections · ' + actual.pending,
            'Attributed detailed tasks · ' + hours(actual.attributed / 1000) + ' · Already included in production labor',
            'Product-only unlinked sessions · ' + actual.unlinked + ' · Excluded from batch labor'
          ]));
        } catch (error) { result.textContent = 'Actual labor retrieval failed · ' + error.message; }
      });
      body.append(records);
      navigation(body,current.itemId,current,message);
      if(!current.processPlan?.profileVersionId){body.append(node('p','Review the batch’s standardized product profile before creating a forecast. Saved historical forecasts remain available above.'));return;}
      const editor = disclosure(latest ? 'Revise Forecast' : 'Create Original Forecast');
      const draft = controls(editor,data,latest,() => current.quantity,() => {},current,message);
      if (draft) {
        let key, requestId;
        editor.append(action(latest ? 'Save Revised Forecast' : 'Save Original Forecast',async () => {
          const payload = { ...draft(),batchState:current.state };
          const fingerprint = JSON.stringify(payload);
          if (key !== fingerprint) { key = fingerprint; requestId = crypto.randomUUID(); }
          await request(savedRoot + '/batches/' + current.id,{ ...payload,requestId });
          visible = null;
          await render();
          if (adminCalendarStartDate && document.getElementById('calendarPanel')?.classList.contains('active')) {
            calendar(document.getElementById('adminCalendar'),toIsoDate(adminCalendarStartDate),adminCalendarLoadSequence);
          }
        },message));
      }
      body.append(editor);
    }
    pane.addEventListener('toggle',async () => {
      if (!pane.open || loaded) return;
      loaded = true;
      try { await render(); }
      catch(error) {
        message.textContent = 'Forecast retrieval failed · ' + error.message;
        body.replaceChildren(action('Retry Forecast Retrieval',render,message));
      }
    });
  }

  function editor(row,input,units,type) {
    const pane = disclosure('Labor forecast settings');
    const body = node('div'), message = node('p');
    pane.append(body,message);
    row.append(pane);
    let loadedLabel, requestKey = 0;
    const reset = () => {
      ++requestKey;
      loadedLabel = null;
      configured.delete(row);
      body.replaceChildren();
    };
    input.addEventListener('change',() => { reset(); if (pane.open) load(); });
    units.addEventListener('input',() => {
      // A quantity edit invalidates the confirmation until the administrator checks the current inputs.
      configured.delete(row);
      const basis = body.querySelector('input[type=checkbox]');
      if (basis) basis.checked = false;
    });
    async function load() {
      const label = input.value;
      if (!label || label === loadedLabel) return;
      const sequence = ++requestKey;
      message.textContent = 'Loading published profiles…';
      try {
        const options = await request(root + '/options?' + new URLSearchParams({label}));
        const history = row.dataset.batchId ? await request(savedRoot + '/batches/' + row.dataset.batchId) : null;
        if (sequence !== requestKey) return;
        loadedLabel = label;
        message.textContent = '';
        body.replaceChildren();
        controls(body,options,history?.snapshots[0],() => units.value === '' ? null : units.valueAsNumber,
          payload => {
            if (!payload) configured.delete(row);
            else configured.set(row,{ ...payload,label,quantity:units.value === '' ? null : units.valueAsNumber,type,existingId:row.dataset.batchId });
          },{ label,date:document.getElementById('schedule_edit_date').value,
            id:row.dataset.batchId,itemName:options.item?.name },message);
        body.append(node('p','If confirmed, the forecast will be saved after Save Day. Scheduling can proceed without a forecast.'));
      } catch(error) {
        if (sequence === requestKey) message.textContent = 'Forecast options could not be loaded · ' + error.message;
      }
    }
    pane.addEventListener('toggle',() => { if (pane.open) load(); });
  }

  function capture() {
    const queue = [];
    for (const type of ['hijnx','sb']) {
      const rows = Array.from(getBatchRows(type).querySelectorAll('.batch-row')).filter(row => row.querySelector('.batch-input').value.trim());
      rows.forEach((row,index) => {
        const value = configured.get(row);
        if (value) queue.push({ ...value,index,requestId:crypto.randomUUID() });
      });
    }
    return queue;
  }

  async function persist(entry) {
    if (!entry.id) throw new Error('The saved batch could not be matched safely. Open its card to retry.');
    if (!entry.body) {
      const history = await request(savedRoot + '/batches/' + entry.id);
      if (!history.batch || history.batch.label !== entry.label || history.batch.quantity !== entry.quantity) {
        throw new Error('The saved batch inputs changed. Review its card before saving the forecast.');
      }
      entry.body = { versionId:entry.versionId,basis:entry.basis,purpose:entry.purpose,previousId:entry.previousId,
        apply:entry.apply,skip:entry.skip,occurrences:entry.occurrences,rateResolutionRevision:entry.rateResolutionRevision,batchState:history.batch.state,requestId:entry.requestId };
    }
    await request(savedRoot + '/batches/' + entry.id,entry.body);
  }

  function retryControl() {
    const area = document.getElementById('calendarForecastRetry');
    area.replaceChildren();
    if (!pending.length) return;
    const output = node('p','Calendar day saved. ' + pending.length + ' confirmed forecast saves could not be verified.');
    area.append(notices(pending.map(entry => entry.label + ' · ' + (entry.error || 'Forecast confirmation pending.'))));
    area.append(output,action('Retry Forecast Saves',async () => {
      if (retryPending) return;
      retryPending = true;
      const retry = pending;
      pending = [];
      try {
        for (const entry of retry) {
          try { await persist(entry); }
          catch(error) { entry.error = error.message; pending.push(entry); }
        }
      } finally { retryPending = false; }
      visible = null;
      if (adminCalendarStartDate) calendar(document.getElementById('adminCalendar'),toIsoDate(adminCalendarStartDate),adminCalendarLoadSequence);
      retryControl();
      if (!pending.length) showMessage('Forecast saves confirmed.', 'success');
    },output));
  }

  async function afterCalendarSave(queue,result) {
    const failures = [];
    const payload = typeof result.tasks === 'string' ? JSON.parse(result.tasks) : result.tasks;
    for (const entry of queue) {
      const rows = payload[entry.type === 'hijnx' ? 'batchHijnx' : 'batchSb'] || [];
      const batch = entry.existingId ? rows.find(row => row.batch_id === entry.existingId) : rows[entry.index];
      entry.id = batch && batch.item === entry.label && (batch.units === '' ? null : Number(batch.units)) === entry.quantity ? batch.batch_id : null;
      try { await persist(entry); }
      catch(error) { entry.error = error.message; failures.push(entry); }
    }
    pending.push(...failures);
    retryControl();
    return failures.length;
  }

  return {batchSummary, calendar, chip, cards, append, editor, capture, afterCalendarSave, returnControl };
})();
