const ProductionLaborAdmin = (() => {
  const panel = document.getElementById('productionLaborPanel');
  if (!panel) return { load() {} };
  panel.innerHTML = `
    <h2>Batch Sessions</h2>
    <p>Batch sessions record production labor. Finalized totals include finished product-only sessions and exclude open sessions, corrections awaiting review, and all Detailed Task Timer records.</p>
    <div class="labor-review-links">
      <a href="#section=review">Labor Review</a>
      <a href="#section=review&amp;queue=attribution">Task attribution review</a>
      <a href="#section=entries">Detailed Timing History</a>
    </div>
    <form class="production-labor-filters">
      <label>From (Central Time) <input type="date" name="from" required></label>
      <label>Through (Central Time) <input type="date" name="to" required></label>
      <label>Employee <select name="employee" aria-label="Employee"></select></label>
      <label>Product <select name="product" aria-label="Product"></select></label>
      <label>Batch <select name="batch" aria-label="Batch"></select></label>
      <label>Status <select name="status" aria-label="Status"><option value="">All statuses</option><option value="running">Running</option>
        <option value="paused">Paused</option><option value="finished">Finished</option><option value="review">Needs review</option></select></label>
      <label>Batch link <select name="link" aria-label="Batch link"><option value="">All activity</option><option value="linked">Linked</option><option value="unlinked">Unlinked</option></select></label>
      <button type="submit">Apply Filters</button>
    </form>
    <p role="status" data-labor-status></p>
    <div class="production-labor-totals"></div>
    <div data-labor-rows></div>
  `;
  const filters = panel.querySelector('form'), status = panel.querySelector('[data-labor-status]');
  const summaries = panel.querySelector('.production-labor-totals'), rows = panel.querySelector('[data-labor-rows]');
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', dateStyle: 'medium', timeStyle: 'short' });
  const attributionFilters = filters.cloneNode(true);
  attributionFilters.setAttribute('aria-label', 'Task attribution filters');
  attributionFilters.elements.status.closest('label').remove();
  attributionFilters.elements.link.closest('label').remove();
  const evidence = window.ProductionEvidence?.appendAdmin(panel, document.getElementById('taskAttributionReview'), attributionFilters);
  let requestSequence = 0;
  function element(tag, text) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    return node;
  }
  function shiftDate() {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date()).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  }
  function minutes(value) { return `${(value / 3_600_000).toFixed(2)} h`; }
  function dateTime(value) { return value ? formatter.format(new Date(value)) + ' CT' : '—'; }
  function batchLabel(snapshot) {
    return snapshot ? `${snapshot.label} · ${snapshot.date} · ${snapshot.company.toUpperCase()} batch ${snapshot.number}` : 'Unlinked';
  }
  async function send(path, data) {
    const response = await adminFetch('/admin/production-labor' + path, data ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
    } : { cache: 'no-store' });
    const result = await response.json().catch(() => null);
    if (!response.ok || result == null) throw new Error(result?.message || 'Could not access production labor.');
    return result;
  }
  function showSummary(totals) {
    summaries.replaceChildren();
    for (const [key, title] of [['employee', 'By employee'], ['product', 'By product'], ['batch', 'By batch'], ['phase', 'By phase'], ['workday', 'By Central workday']]) {
      const group = element('div');
      group.append(element('h3', title));
      if (!totals[key].length) group.append(element('p', 'No finalized hours.'));
      for (const row of totals[key]) group.append(element('p', `${row.name} · ${minutes(row.active_ms)}`));
      summaries.append(group);
    }
  }
  function correction(session, parent) {
    if (parent.querySelector('.production-correction')) return;
    const form = element('form');
    form.className = 'production-correction';
    const localFormatter=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',
      day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
    const inputs={};
    function field(name,label,type,value,required=false) {
      const wrapper=element('label',label),input=element(type==='textarea'?'textarea':type==='select'?'select':'input');
      input.name=name;input.setAttribute('aria-label',label);input.required=required;
      if(type==='select') {
        for(const [key,text] of [['','Choose only if the time repeats'],['first','First occurrence'],['second','Second occurrence']]) input.add(new Option(text,key));
      } else if(type!=='textarea') input.type=type;
      if(type==='time') input.step='1';
      if(type==='textarea') input.maxLength=2000;
      input.value=value || '';
      wrapper.append(input);form.append(wrapper);inputs[name]=input;
    }
    const original={};
    for(const [key,label,stamp] of [['start','Start',session.started_at],['finish','Finish',session.finished_at]]) {
      const parts=Object.fromEntries(localFormatter.formatToParts(new Date(stamp)).map(({type,value})=>[type,value]));
      original[key]={stamp,date:[parts.year,parts.month,parts.day].join('-'),time:[parts.hour,parts.minute,parts.second].join(':')};
      field(key+'_date',label+' date','date',original[key].date,true);
      field(key+'_time',label+' time (Central)','time',original[key].time,true);
      field(key+'_occurrence',label+' repeated time','select','');
    }
    field('notes','Notes','textarea',session.notes);
    field('reason','Correction or review reason','textarea','',true);
    function values() {
      const body={revision:session.revision,notes:inputs.notes.value,reason:inputs.reason.value};
      for(const [key,utc] of [['start','started_at'],['finish','finished_at']]) {
        const date=inputs[key+'_date'].value;
        const time=inputs[key+'_time'].value.padEnd(8,':00');
        const occurrence=inputs[key+'_occurrence'].value;
        if(date===original[key].date&&time===original[key].time&&!occurrence)body[utc]=original[key].stamp;
        else body[key+'_local']={date,time,occurrence};
      }
      return body;
    }
    const save = element('button', 'Save Correction');
    const cancel = element('button', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', () => form.remove());
    const feedback = element('p');
    feedback.setAttribute('role', 'status');
    let previewKey;
    const preview=element('button','Preview Correction');
    preview.type='button';
    save.disabled=true;
    form.addEventListener('input',()=>{save.disabled=true;previewKey=null;});
    preview.onclick=async()=>{
      if(!form.reportValidity()) return;
      const body=values(), key=JSON.stringify(body);
      preview.disabled=true;save.disabled=true;
      try {
        const result=await send('/'+session.id+'/correction-preview',body);
        if(JSON.stringify(values())!==key)return;
        feedback.replaceChildren(element('p',dateTime(result.start)+' → '+dateTime(result.finish)),
          element('p','Duration '+minutes(result.duration_ms)+' · Active '+minutes(result.active_ms)+' · Paused '+minutes(result.paused_ms)),
          element('p',result.conflicts.length?'The correction still overlaps. Saving will retain the original interval for review.':'No session overlap found.'),
          conflictList(result.conflicts));
        previewKey=key;save.disabled=false;
      } catch(error) {feedback.textContent=error.message;}
      finally {preview.disabled=false;}
    };
    form.append(preview, save, cancel, feedback);
    let pending;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      const body = values();
      const key = JSON.stringify(body);
      if(key!==previewKey)return;
      if (pending?.key !== key) pending = { key, id: crypto.randomUUID() };
      try {
        const result = await send('/' + session.id + '/correct', { ...body, request_id: pending.id });
        await query(result.review_status === 'pending'
          ? 'Overlapping correction recorded for review. The original interval remains unchanged.'
          : 'Correction saved with the original activity history.');
      } catch (error) { feedback.textContent = error.message; }
      finally { save.disabled = false; }
    });
    parent.append(form);
  }

  function conflictList(conflicts) {
    const list=element('ul');
    for(const row of conflicts) {
      const batch=row.batch_snapshot?JSON.parse(row.batch_snapshot):null;
      list.append(element('li',[row.employee_name,row.item_name,batchLabel(batch),row.status,
        dateTime(row.started_at)+' → '+dateTime(row.finished_at),minutes(row.overlap_ms)+' overlap'].join(' · ')));
    }
    return list;
  }

  function renderSession(session, serverNow) {
    const card = element('article');
    card.className = 'production-session';
    const batch = session.batch_snapshot && JSON.parse(session.batch_snapshot);
    const open = session.status !== 'finished';
    const runningDelta = session.status === 'running' ? Math.max(0, Date.parse(serverNow) - Date.parse(session.updated_at)) : 0;
    const pausedDelta = session.status === 'paused' ? Math.max(0, Date.parse(serverNow) - Date.parse(session.paused_at)) : 0;
    card.append(
      element('h4', `${session.employee_name} · ${session.item_name}`),
      element('p', `${batchLabel(batch)} · ${session.phase || 'Unclassified'}`),
      element('p', `${dateTime(session.started_at)} → ${dateTime(session.finished_at)}`),
      element('p', `${minutes(session.active_ms + runningDelta)} ${open ? 'provisional active' : 'recorded active'} · ${minutes(session.paused_ms + pausedDelta)} paused · ${session.status}`),
      element('p', session.review_status === 'pending' ? 'Needs review. Excluded from finalized totals.'
        : open ? 'Open session. Excluded from finalized totals.' : `${minutes(session.report_active_ms)} in the selected date range`)
    );
    if(session.review_status==='pending') {
      const context=element('div');
      context.setAttribute('role','status');
      context.textContent='Loading review reason…';
      card.append(context);
      send('/'+session.id+'/review-context').then(value=>context.replaceChildren(element('p',value.reason),
        conflictList(value.conflicts))).catch(error=>{context.textContent=error.message;});
    }
    if (session.batch_id && batch) {
      const links = element('div');
      links.className = 'labor-review-links';
      const outstanding = element('a', 'View batch in Outstanding Production');
      outstanding.href = '#section=outstandingProduction';
      outstanding.addEventListener('click', event => {
        event.preventDefault();
        showAdminTab('outstandingProduction', { batchId: session.batch_id });
      });
      links.append(outstanding);
      if (batch.date === shiftDate()) {
        const daily = element('a', 'View batch in Today’s Production');
        daily.href = '#section=daily';
        daily.addEventListener('click', event => {
          event.preventDefault();
          showAdminTab('daily', { batchId: session.batch_id });
        });
        links.append(daily);
      }
      card.append(links);
    }
    if (session.phase_active_ms) {
      const values = Object.entries(session.phase_active_ms).filter(([, ms]) => ms).map(([name, ms]) => `${name}: ${minutes(ms)}`);
      if (values.length) card.append(element('p', values.join(' · ')));
    }
    if (session.notes) card.append(element('p', session.notes));
    if (!open) {
      const edit = element('button', session.review_status === 'pending' ? 'Review Correction' : 'Correct Session');
      edit.type = 'button';
      edit.addEventListener('click', () => correction(session, card));
      card.append(edit);
    }
    const history = element('details');
    history.append(element('summary', 'Activity History'));
    history.addEventListener('toggle', async () => {
      if (!history.open || history.childElementCount > 1) return;
      const list = element('ul');
      history.append(list);
      try {
        for (const event of await send('/' + session.id + '/history')) {
          const info = JSON.parse(event.details);
          list.append(element('li', [event.action.replaceAll('_', ' '), dateTime(event.effective_at),
            `recorded ${dateTime(event.recorded_at)}`, event.actor, info.reason, event.action === "phase" && `${info.from || "unclassified"} → ${info.phase || "unclassified"}`,
            info.prior && `prior interval ${dateTime(info.prior.started_at)} to ${dateTime(info.prior.finished_at)}`,
            info.proposed && `proposed ${dateTime(info.proposed.started_at)} to ${dateTime(info.proposed.finished_at)}`,
            info.overlapping_session_id && `overlaps session ${info.overlapping_session_id}`].filter(Boolean).join(' · ')));
        }
      } catch (error) { list.append(element('li', error.message)); }
    });
    card.append(history);
    return card;
  }
  async function query(message = '') {
    const version = ++requestSequence;
    status.textContent = 'Loading production labor…';
    try {
      const result = await send('?' + new URLSearchParams(new FormData(filters)));
      if (version !== requestSequence) return;
      showSummary(result.totals);
      rows.replaceChildren(...result.sessions.map(session => renderSession(session, result.now)));
      if (!result.sessions.length) rows.append(element('p', 'No production sessions matched these filters.'));
      const reviewCount = result.sessions.filter(session => session.review_status === 'pending').length;
      status.textContent = [message, reviewCount + ' sessions need correction review in these results.'].filter(Boolean).join(' ');
    } catch (error) { if (version === requestSequence) status.textContent = 'Correction review count unavailable. ' + error.message; }
  }
  function populate(select, choices, placeholder, label = item => item.name) {
    const saved = select.value;
    select.replaceChildren(new Option(placeholder, ''), ...choices.map(item => new Option(label(item), item.id)));
    if (choices.some(item => String(item.id) === saved)) select.value = saved;
  }
  async function populateFilters(form) {
    form.elements.from.value ||= shiftDate();
    form.elements.to.value ||= shiftDate();
    const options = await send('/options');
    populate(form.elements.employee, options.employees, 'All employees');
    populate(form.elements.product, options.products, 'All products');
    populate(form.elements.batch, options.batches, 'All batches', batchLabel);
  }

  async function load(context) {
    if (context?.status && ['review', 'running', 'paused', 'today'].includes(context.status)) {
      filters.reset();
      filters.elements.from.value = filters.elements.to.value = shiftDate();
      filters.elements.status.value = context.status === 'today' ? '' : context.status;
    }
    try {
      await populateFilters(filters);
      await query();
    } catch (error) { status.textContent = 'Correction review count unavailable. ' + error.message; }
  }

  async function openAttribution() {
    if (!attributionFilters.elements.from.value) {
      attributionFilters.elements.from.value = filters.elements.from.value;
      attributionFilters.elements.to.value = filters.elements.to.value;
      try {
        await populateFilters(attributionFilters);
        for (const key of ['employee', 'product', 'batch']) attributionFilters.elements[key].value = filters.elements[key].value;
      } catch (error) {
        attributionFilters.prepend(element('p', 'Attribution filter options unavailable. ' + error.message));
      }
    }
    return evidence?.open();
  }
  filters.addEventListener('submit', event => { event.preventDefault(); query(); });
  return { load, openAttribution, attributionOpen: () => evidence?.isOpen() };
})();
