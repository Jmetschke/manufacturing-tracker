window.ProductionRequirements = (() => {
  const panel = document.getElementById('productionRequirementsPanel');
  const url = '/admin/production-requirements';
  let data, item, version, original, selectedTask, busy, selection = 0;
  const pending = new Map();
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const number = value => value == null ? 'Unavailable' : new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 }).format(value);
  const options = values => values.map(value => [value,value]);
  const emptyBasis = () => ({ unit: null, confirmed: false });
  const action = (label, handler) => {
    const button = node('button', label);
    button.type = 'button';
    button.onclick = () => Promise.resolve().then(handler).catch(error => message(error.message));
    return button;
  };
  function status() {
    const element = node('p');
    element.setAttribute('role','status');
    return element;
  }
  const feedback = status(), filters = node('div', null, 'requirements-grid'), portfolio = node('div'), workspace = node('div');
  const assignmentEditor = node('details',null,'requirements-card');
  assignmentEditor.hidden=true;
  panel.append(node('h3','Production Requirements'),feedback,filters,portfolio,workspace,assignmentEditor);
  const crossLocation=node('details',null,'requirements-card');
  crossLocation.append(node('summary','Cross-location configuration'));
  panel.append(crossLocation);
  window.ProductionRateMatches?.mount(crossLocation);
  window.ProductionRateReview?.mount(crossLocation);

  function message(text) { feedback.textContent = text || ''; }
  function list(values) {
    const result = node('ul');
    for (const value of values) result.append(node('li',value));
    return result;
  }
  function field(parent, label, { type = 'text', value, choices, onChange } = {}) {
    const wrap = node('label', label);
    const input = node(choices ? 'select' : type === 'textarea' ? 'textarea' : 'input');
    input.setAttribute('aria-label',label);
    if (choices) for (const [key,name] of choices) input.add(new Option(name,key));
    else if (type !== 'textarea') input.type = type;
    if (type === 'number') input.step = 'any';
    if (type === 'checkbox') input.checked = value === true;
    else input.value = value ?? '';
    if (onChange) input.addEventListener(choices ? 'change' : 'input', () => {
      onChange(type === 'checkbox' ? input.checked : type === 'number' ? (input.value === '' ? null : input.valueAsNumber) : input.value);
    });
    wrap.append(input);
    parent.append(wrap);
    return input;
  }
  const search = field(filters, 'Search products', { type: 'search', onChange: renderList });
  const brand = field(filters, 'Production company', { choices: [['','All companies']], onChange: renderList });
  const state = field(filters, 'Profile status', { choices: [['','All statuses'], ['draft','Has draft'],
    ['published','Published'], ['archived','Archived'], ['none','No profile']], onChange: renderList });

  let activeAssignments, activeAssignmentItem, assignmentLoad=0;
  const manualEntries=new Map();
  let mappingDirty=false;
  function renderAssignments() {
    assignmentEditor.replaceChildren(node('summary','Legacy task assignments'));
    assignmentEditor.hidden=!activeAssignments||Boolean(version?.config.standardized);
    const area=node('div'), notice=status();
    assignmentEditor.append(notice,area);
    if (!activeAssignments) return;
    const model=activeAssignments, rows=model.rows.slice();
    const description=node('p',model.incomplete
      ? 'Legacy forecast incomplete. Review existing task assignments or configure a standardized draft.'
      : 'Historical timing and the currently approved forecast rate are shown separately.');
    const available=field(area,'Task library',{choices:[['','Choose task'],...data.tasks.map(task=>[task.id,task.name])]});
    const listing=node('ol');
    const redraw=()=>{
      listing.replaceChildren();
      rows.forEach((row,index)=>{
        const entry=node('li');
        const unit=row.unit || 'recorded unit (basis unconfirmed)';
        const timing=row.historicalSeconds==null?'No data available':number(row.historicalSeconds)+' seconds per '+unit;
        entry.append(node('strong',row.name),node('p','Historical average · '+timing),
          ...(row.rateProvenance?[node('p','Effective forecast rate · '+number(row.resolvedSeconds)+' seconds · '+(row.rateProvenance.label||row.rateProvenance.source.replaceAll('_',' ')))]:[]),
          node('p',row.approvedSeconds==null?'Forecast rate unavailable':
            'Approved forecast rate · '+number(row.approvedSeconds)+' seconds per '+row.approvedBasis));
        if(row.warnings?.length) entry.append(node('p','History needs review · '+row.warnings.join(' ')));
        if(row.designation && row.designation!=='required') entry.append(node('p',row.designation));
        for(const [step,label] of [[-1,'Move up'],[1,'Move down']]) {
          const move=action(label,()=>{
            [rows[index],rows[index+step]]=[rows[index+step],rows[index]];
            redraw();
          });
          move.setAttribute('aria-label',label+' '+row.name);
          move.disabled=index+step<0 || index+step>=rows.length;
          entry.append(move);
        }
        const remove=action('Remove',()=>{rows.splice(index,1);redraw();});
        remove.setAttribute('aria-label','Remove '+row.name);
        entry.append(remove);
        listing.append(entry);
      });
    };
    area.prepend(node('h4','Assigned Tasks'),description);
    area.append(action('Add task',()=>{
      const task=data.tasks.find(value=>String(value.id)===available.value);
      if(!task) throw Error('Choose a task from the library.');
      if(rows.some(row=>row.taskId===task.id)) throw Error('This task is already assigned.');
      rows.push({key:'task:'+task.id,name:task.name,taskId:task.id});
      redraw();
    }),listing,action('Save task assignments',async()=>{
      area.inert=true;
      try {
        await write('/items/'+activeAssignmentItem+'/assignments',{
          versionId:model.versionId,keys:rows.map(row=>row.key)
        });
        await load();
        if(item)await selectProduct(data.items.find(row=>row.id===item.id),null);
        message('Task assignments saved.');
      } finally { area.inert=false; }
    }));
    redraw();
  }

  async function loadAssignments(id) {
    const sequence=++assignmentLoad;
    if(!id) { activeAssignments=null;activeAssignmentItem=null;renderAssignments();return; }
    message('Loading historical timing…');
    const result=await api('/items/'+id+'/assignments');
    if(sequence!==assignmentLoad) return;
    activeAssignmentItem=id;activeAssignments=result;
    renderAssignments();
    message('');
  }
  async function api(path, { method = 'GET', body } = {}) {
    const response = await fetch(path.startsWith('/admin/') ? path : url + path, { cache: 'no-store', method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body && JSON.stringify(body) });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.issues?.join(' · ') || result?.message || 'Production Requirements is unavailable.');
    return result;
  }
  async function write(path, body, method = 'POST') {
    if (busy) return null;
    const key = JSON.stringify([path,method,body]);
    if (!pending.has(key)) pending.set(key, crypto.randomUUID());
    busy = true;
    workspace.inert = true;
    message('Saving production requirements…');
    try {
      const result = await api(path,{ method, body: { ...body, requestId: pending.get(key) } });
      pending.delete(key);
      message('Saved.');
      return result;
    } finally {
      busy = false;
      workspace.inert = false;
    }
  }
  function hasEdits() {
    return version?.status === 'draft' && (JSON.stringify([version.config,version.requirements]) !== original||manualEntries.size>0);
  }
  function canLeave() {
    return (!hasEdits()&&!mappingDirty) || window.confirm('Discard unsaved profile changes?');
  }
  function needSaved() {
    if (hasEdits()) throw new Error('Save the draft before previewing, approving, or publishing.');
  }
  async function load() {
    data = await api('');
    const savedBrand = brand.value;
    brand.replaceChildren(new Option('All companies',''), ...[...new Set(data.items.map(row => row.brand).filter(Boolean))].sort().map(name => new Option(name,name)));
    brand.value = savedBrand;
    renderList();
  }
  function renderList() {
    if (!data) return;
    const products = data.items.filter(row => (!search.value || row.name.toLowerCase().includes(search.value.trim().toLowerCase())) &&
      (!brand.value || row.brand === brand.value) && (!state.value ||
      (state.value === 'draft' && row.profile?.draft) || (state.value === 'none' ? !row.profile : row.profile?.status === state.value)));
    const select = node('select');
    select.setAttribute('aria-label','Product');
    select.add(new Option('Choose product',''));
    for (const row of products) {
      const status = row.profile ? row.profile.status + ' v' + row.profile.version : 'No profile';
      select.add(new Option(row.name + ' · ' + status + (row.profile?.draft && row.profile.status !== 'draft' ? ' · Draft available' : ''), row.id));
    }
    select.value = item?.id ?? '';
    select.onchange = () => {
      const next = data.items.find(row => row.id === Number(select.value));
      if (!next || !canLeave() || busy) { select.value = item?.id ?? ''; return; }
      selectProduct(next, null).catch(error => message(error.message));
    };
    portfolio.replaceChildren(select);
    if (!products.length) portfolio.append(node('p','No products match these filters.'));
  }
  async function selectProduct(next, versionId, taskId) {
    const request = ++selection;
    item = next;
    manualEntries.clear();mappingDirty=false;
    activeAssignments=null;activeAssignmentItem=null;assignmentEditor.hidden=true;
    selectedTask = taskId;
    version = null;
    original = null;
    workspace.replaceChildren(node('p','Loading profile versions…'));
    const history = await api('/items/' + item.id + '/versions');
    if (request !== selection) return;
    const choice = versionId || item.profile?.draft?.id || item.profile?.versionId || history[0]?.id;
    await renderWorkspace(history, choice, request);
    if(request===selection)renderList();
  }
  async function renderWorkspace(history, versionId, request = selection) {
    const result = versionId && await api('/versions/' + versionId);
    if (request !== selection) return;
    version = result || null;
    manualEntries.clear();mappingDirty=false;
    original = version ? JSON.stringify([version.config,version.requirements]) : null;
    const identity = node('section', null, 'requirements-card');
    const header = item.name + ' · #' + item.id + (item.brand ? ' · ' + item.brand : '');
    identity.append(node('h4',header),node('p',version?('Version '+version.version+' · '+version.status+(version.review.forecastReady?' · Forecast ready':' · Configuration or estimates incomplete')):'No production profile'));
    if (history.length) {
      const choose = field(identity, 'Profile version history', {
        choices: history.map(row => [row.id, 'Version ' + row.version + ' · ' + (row.archived ? 'archived' : row.status) +
          (row.effective_date ? ' · Effective ' + row.effective_date : '')]), value: versionId,
        onChange: async key => {
          if (!canLeave() || busy) { choose.value = version?.id || ''; return; }
          try { await renderWorkspace(history,key,++selection); }
          catch (error) { message(error.message); }
        }
      });
    }
    if (version) {
      const link = action('Open Production Data Readiness', () => {
        showAdminTab('productionReadiness');
        return ProductionReadiness.forProduct(item.name);
      });
      identity.append(link);
    }
    workspace.replaceChildren(identity);
    globalThis.ProductionCardForecasts?.returnControl(identity);
    if (!history.some(row => row.status === 'draft' && !row.archived)) {
      const controls=node('div',null,'readiness-controls');
      controls.append(action(version?.config.standardized?'Create New Draft from This Version':'Start Standardized Process Draft',()=>create(version?.config.standardized?{mode:'copy',sourceVersionId:version.id}:{mode:'standardized'})));
      identity.append(controls);
      const legacy=node('details');legacy.append(node('summary','Advanced profile options'),copyPanel());
      if(!version?.config.standardized)legacy.append(action('Start Blank Draft',()=>create({mode:'blank'})),action('Import Diagnostic Suggestions',()=>create({mode:'import'})));
      if(version&&!version.config.standardized)legacy.append(action('Create New Draft from This Version',()=>create({mode:'copy',sourceVersionId:version.id})));
      identity.append(legacy);
    }
    if(version)renderVersion();
    else{
      const processes=node('section',null,'requirements-card');
      processes.append(node('h4','Standard manufacturing processes'));
      for(const name of ['Cooking','Post Cooking Processing','Packaging','Sealed','Counted','Final Count in METRC'])processes.append(node('p',name+' · Applicable by default · Estimate unavailable'));
      workspace.append(processes);
    }
    if(!version?.config.standardized)loadAssignments(item.id).catch(error=>message(error.message));

  }
  function transitionPanel(profile){
    const box=node('details'),content=node('div'),result=node('div');box.append(node('summary','Review Active Batch Transition'),content,result);
    const batch=field(content,'Permanent batch ID'),reason=field(content,'Transition reason'),reviewer=field(content,'Reviewing administrator');
    const mapping={};let inspected;
    async function preview(){
      const value=await api('/admin/production-process-transition/'+encodeURIComponent(batch.value.trim())+'/preview',{method:'POST',body:{versionId:profile.id,mappings:mapping}});
      inspected=value;result.replaceChildren(node('p','Cook date '+value.date),node('h4','Historical tasks and completion'));
      for(const task of value.tasks){const line=node('div');line.append(node('p',task.text+' · '+(task.scheduleDate||'Unscheduled')+' · '+number(task.totalHours)+' hours · Completed dates '+(task.completedDates||[]).join(', ')));
        field(line,'Map '+task.text+' · '+task.batch_task_id.slice(0,8),{choices:[['','Defer'],['excluded','Exclude'],...profile.requirements.filter(row=>row.disposition==='included').map(row=>[row.processKey,row.name])],value:mapping[task.batch_task_id]||'',onChange:key=>{if(key)mapping[task.batch_task_id]=key;else delete mapping[task.batch_task_id];inspected=null;}});result.append(line);}
      result.append(node('h4','Proposed processes'),list(value.rows.map(row=>row.name+' · '+row.status+' · '+(row.scheduledDate||'Unscheduled')+' · '+number(row.scheduledHours)+' hours')),
        node('h4','Saved forecasts retained'),list(value.forecasts.map(row=>'Revision '+row.revision+' · '+number(row.estimate.totalLaborSeconds)+' seconds')),
        node('h4','Review issues'),list(value.conflicts));
      if(!value.conflicts.length){const confirmed=field(result,'Confirm this individual transition',{type:'checkbox'});
        result.append(action('Approve Batch Transition',async()=>{if(!confirmed.checked||inspected!==value)throw Error('Review and confirm the current transition.');
          await write('/admin/production-process-transition/'+encodeURIComponent(batch.value.trim())+'/apply',{versionId:profile.id,mappings:mapping,token:value.token,confirmed:true,reason:reason.value,reviewer:reviewer.value});result.replaceChildren(node('p','Standardized process transition saved. Historical forecasts retained.'));}));}
    }
    content.append(action('Preview Batch Transition',preview));return box;
  }
  async function refresh(result) {
    if (!result) return;
    await load();
    const refreshed = data.items.find(row => row.id === result.item_id);
    await selectProduct(refreshed, result.id, selectedTask);
    renderList();
  }
  async function create(body) {
    await refresh(await write('/items/' + item.id + '/versions', {...body,simpleDefaults:body.mode==='standardized'}));
  }
  function copyPanel() {
    const box = node('details'), content = node('div',null,'requirements-grid');
    box.append(node('summary','Copy Configuration from Another Product'), content);
    const copies = {};
    const source = field(content, 'Source product', { choices: [['','Choose source product'],
      ...data.items.filter(row => row.id !== item.id && row.profile).map(row => [row.id,row.name])] });
    const versions = field(content,'Source version',{ choices:[['','Choose finalized version']] });
    source.onchange = async () => {
      try {
        const selected = source.value;
        if (!selected) { versions.replaceChildren(new Option('Choose finalized version','')); return; }
        const history = await api('/items/' + selected + '/versions');
        if (source.value !== selected) return;
        versions.replaceChildren(new Option('Choose finalized version',''), ...history.filter(row => row.status !== 'draft')
          .map(row => new Option('Version ' + row.version + (row.archived ? ' · archived' : ' · published'),row.id)));
      } catch(error) { message(error.message); }
    };
    for (const [key,label] of Object.entries({ mappings:'Copy task mappings', bases:'Copy quantity bases for review',
      conversions:'Copy conversions for review', labor:'Copy labor methods and waiting time', rates:'Show source rates as suggestions',
      notes:'Copy profile notes' })) field(content,label,{type:'checkbox',onChange:value => { copies[key] = value; }});
    box.append(node('p','Requirement names, phases and order are copied. Copied bases, conversions and rates require confirmation for this product.'),
      action('Create Copied Draft', () => {
        if (!versions.value) throw new Error('Choose a finalized source version.');
        return create({ mode:'copy',sourceVersionId:versions.value,copy:copies });
      }));
    return box;
  }

  const conversionLabels = { unit:'One task unit per matching scheduled unit', ratio:'Multiply by an explicit factor', group:'One unit per group',
    fixed:'Fixed task quantity per batch', weight:'Explicit weight-to-weight factor' };
  const laborLabels = { quantity:'Labor proportional to quantity','fixed-batch':'Fixed labor per batch',
    'fixed-occurrence':'Fixed labor per occurrence','setup-plus-quantity':'Fixed setup plus quantity labor',manual:'Manual labor estimate per batch' };
  function basisFields(parent, label, basis) {
    const wrap = node('fieldset');
    wrap.append(node('legend',label));
    const custom = data.options.bases.includes(basis.unit) || !basis.unit ? '' : basis.unit.replace(/^other: /,'');
    const input = field(wrap,'Measurement basis',{ value:custom ? 'other' : basis.unit,
      choices:[['','Unresolved'],...options(data.options.bases),['other','Other unit']] });
    const other = field(wrap,'Other unit name',{value:custom});
    const check = field(wrap,'Confirm this basis',{type:'checkbox',value:basis.confirmed,
      onChange:value => { basis.confirmed = value; }});
    const sync = () => {
      other.parentElement.hidden = input.value !== 'other';
      check.checked = false;
      basis.confirmed = false;
      basis.unit = input.value === 'other' ? (other.value.trim() ? 'other: ' + other.value.trim() : null) : input.value || null;
    };
    other.parentElement.hidden = input.value !== 'other';
    other.oninput = input.onchange = sync;
    parent.append(wrap);
  }
  function conversionFields(parent, label, req, key, units = () => key === 'scheduleConversion'
    ? [version.config.batchBasis, req.taskBasis] : [req.taskBasis, req.timingBasis]) {
    const wrap = node('fieldset');
    wrap.append(node('legend',label));
    const initial = req[key] || {};
    const method = field(wrap,'Calculation method',{value:initial.method,
      choices:[['','Unresolved'],...data.options.conversions.filter(value => key !== 'timingConversion' || value !== 'fixed')
        .map(value => [value, key === 'timingConversion' && value === 'unit' ? 'One historical unit per matching task unit' : conversionLabels[value]])]});
    const factor = field(wrap,'Factor, group size, or fixed quantity',{type:'number',value:initial.factor});
    const rounding = field(wrap,'Rounding',{value:initial.rounding,choices:[['','Choose rounding'],...options(data.options.rounding)]});
    const check = field(wrap,'Confirm conversion and rounding',{type:'checkbox',value:initial.confirmed});
    const change = event => {
      if (event.target !== check) check.checked = false;
      factor.disabled = method.value === 'unit' || !method.value;
      const [source,target] = units();
      req[key] = method.value ? { method:method.value, factor:method.value === 'unit' ? 1 : factor.valueAsNumber,
        rounding:rounding.value, confirmed:check.checked,
        binding:check.checked ? JSON.stringify([method.value === 'fixed' ? null : source.unit,target.unit]) : null } : null;
    };
    factor.disabled = method.value === 'unit' || !method.value;
    wrap.addEventListener('input',change);
    parent.append(wrap);
  }
  function taskOptions() {
    return [['','No task selected'], ...data.tasks.map(task => [task.id,task.name + ' · #' + task.id])];
  }
  function edit(parent, object, key, label, settings = {}) {
    return field(parent,label,{ value:object[key], ...settings, onChange:value => {
      object[key] = settings.task ? Number(value) || null : value;
    }});
  }

  const hoursLabel=seconds=>seconds==null?'Unknown':number(seconds/3600)+' person-hours';
  function laborDuration(seconds){
    if(seconds==null||!Number.isFinite(seconds))return 'Unavailable';
    if(seconds>0&&seconds<1)return number(seconds)+' sec';
    const rounded=Math.round(seconds),hours=Math.floor(rounded/3600),minutes=Math.floor(rounded%3600/60),remainder=rounded%60;
    return [hours?number(hours)+' hr':null,minutes?minutes+' min':null,remainder||!hours&&!minutes?remainder+' sec':null].filter(Boolean).join(' ');
  }
  const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:document.body.dataset.appLocation==='NY'?'America/New_York':'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  function unitRule(source,target){return {method:'unit',factor:1,rounding:'exact',confirmed:true,binding:JSON.stringify([source.unit,target.unit])};}
  function hasStandardSequence(rows){
    let previous=null;
    return rows.filter(row=>row.disposition==='included').every(row=>{
      const expected=previous?[{key:previous,waitHours:0}]:[];
      previous=row.processKey;
      return JSON.stringify(row.processDependencies||[])===JSON.stringify(expected);
    });
  }
  function updateApplicability(req,value){
    const standard=hasStandardSequence(version.requirements);
    req.disposition=value;req.reviewed=true;
    if(standard){
      let previous=null;
      for(const row of version.requirements){
        row.processDependencies=row.disposition==='included'&&previous?[{key:previous,waitHours:0}]:[];
        if(row.disposition==='included')previous=row.processKey;
      }
    }else if(value==='excluded'){
      for(const row of version.requirements)row.processDependencies=row.processDependencies.filter(dep=>dep.key!==req.processKey);
    }
  }
  function inheritBasis(unit,previous){
    const basis={unit,confirmed:Boolean(unit)};
    const sameOrEmpty=value=>!value?.unit||value.unit===previous;
    function adjustRule(row,key,source,target){
      const rule=row[key];
      if(source.confirmed&&target.confirmed&&source.unit===target.unit&&(!rule||(rule.method==='unit'&&rule.rounding==='exact')))row[key]=unitRule(source,target);
    }
    if(sameOrEmpty(version.config.outputBasis))version.config.outputBasis={...basis};
    version.config.batchBasis=basis;
    for(const req of version.requirements){
      if(sameOrEmpty(req.taskBasis))req.taskBasis={...basis};
      // Fixed batch estimates do not depend on historical units. Inherit an
      // empty timing basis for configuration only, never for historical records.
      if(sameOrEmpty(req.timingBasis)&&!req.timingTaskId&&(!req.approval||!['quantity','setup-plus-quantity'].includes(req.labor.method)))req.timingBasis={...req.taskBasis};
      if(sameOrEmpty(req.outputBasis))req.outputBasis={...req.taskBasis};
      adjustRule(req,'scheduleConversion',basis,req.taskBasis);
      adjustRule(req,'timingConversion',req.taskBasis,req.timingBasis);
      if(req.outputSource!=='handled')adjustRule(req,'outputConversion',req.taskBasis,req.outputBasis);
    }
  }
  function confirmRoutineReview(){
    version.config.processConfirmed=true;
    version.config.processReview||='Administrator reviewed the applicable manufacturing processes and standard batch configuration.';
    version.config.effectiveDate||=today();
    for(const req of version.requirements){
      if(req.disposition==='suggested')throw Error('Choose Applicable or Not Applicable for every process.');
      req.reviewed=true;
      req.reviewNote||='Administrator reviewed process applicability in Production Requirements.';
      if(!req.labor.method)req.labor={method:'fixed-batch',waitingSeconds:0,setupSeconds:null};
      if(!req.approval){req.rateState='unresolved';req.unresolvedReason||='Labor estimate not yet available.';}
      if(manualEntries.has(req.id)){
        const value=manualEntries.get(req.id);
        if(value===null){req.rateState='unresolved';req.unresolvedReason='Administrator cleared the manual estimate.';}
        else{
          if(req.disposition!=='included'||!Number.isFinite(value)||value<=0)throw Error('Enter a positive person-hour estimate for applicable processes.');
          req.labor={method:'fixed-batch',waitingSeconds:req.labor.waitingSeconds??0,setupSeconds:null};
        }
      }
    }
  }
  async function saveStandardDraft(){
    if(busy)return;
    confirmRoutineReview();
    // A single review saves configuration using the normal versioned API, then
    // approves each explicitly entered manual estimate using its own audit event.
    try{
      const saved=await write('/versions/'+version.id,{revision:version.revision,config:version.config,requirements:version.requirements},'PUT');
      if(!saved)return;
      version=saved;original=JSON.stringify([version.config,version.requirements]);
      if(version.requirements.some(req=>req.disposition==='included'&&!req.approval&&req.rateState!=='unresolved'&&!manualEntries.has(req.id))){
        for(const req of version.requirements)if(req.disposition==='included'&&!req.approval&&!manualEntries.has(req.id)){req.rateState='unresolved';req.unresolvedReason||='Estimate requires review after configuration changed.';}
        version=await write('/versions/'+version.id,{revision:version.revision,config:version.config,requirements:version.requirements},'PUT');
        original=JSON.stringify([version.config,version.requirements]);
      }
      for(const [id,value] of [...manualEntries]){
        if(value!==null){
          const updated=await write('/versions/'+version.id+'/approve',{revision:version.revision,requirementId:id,source:'manual',seconds:value*3600,estimate:true,reason:'Administrator entered reviewed combined person-hours per standard batch.'});
          if(!updated)throw Error('Manual estimate was not saved. Review and retry.');
          version=updated;original=JSON.stringify([version.config,version.requirements]);
        }
        manualEntries.delete(id);
      }
      await refresh(version);
    }catch(error){
      rerenderVersion();
      throw error;
    }
  }
  function renderStandardVersion(){
    const draft=version.status==='draft',config=version.config,settings=node('section',null,'requirements-card');
    const grid=node('fieldset',null,'requirements-grid standard-product-fields');
    grid.disabled=!draft;
    settings.append(node('h4','Standard batch'),grid);
    edit(grid,config,'batchQuantity','Standard batch quantity',{type:'number'});
    const unit=field(grid,'Unit of measurement',{choices:[['','Choose unit'],...options(data.options.bases),['other','Other unit']],value:data.options.bases.includes(config.batchBasis.unit)?config.batchBasis.unit:config.batchBasis.unit?'other':''});
    const other=field(grid,'Custom unit',{value:config.batchBasis.unit?.startsWith('other: ')?config.batchBasis.unit.slice(7):''});
    other.parentElement.hidden=unit.value!=='other';
    const syncBasis=()=>{
      const previous=config.batchBasis.unit;
      const selected=unit.value==='other'?(other.value.trim()?'other: '+other.value.trim().toLowerCase():null):unit.value||null;
      other.parentElement.hidden=unit.value!=='other';
      inheritBasis(selected,previous);
      updateSummary();
    };
    unit.onchange=other.oninput=syncBasis;
    // If an existing product already has a confirmed unit, fill only unresolved
    // standard conversions in an explicitly edited draft, never a published version.
    const profileAdvanced=node('details');profileAdvanced.append(node('summary','Advanced profile settings'));
    const advancedFields=node('fieldset',null,'requirements-grid');advancedFields.disabled=!draft;
    edit(advancedFields,config,'effectiveDate','Effective date',{type:'date'});
    basisFields(advancedFields,'Actual batch output basis',config.outputBasis);
    edit(advancedFields,config,'notes','Profile notes',{type:'textarea'});
    profileAdvanced.append(advancedFields);settings.append(profileAdvanced);
    workspace.append(settings);
    const rows=node('section',null,'requirements-card standard-processes');
    rows.append(node('h4','Manufacturing processes'));
    rows.append(node('p','Labor estimate completeness · standard production batch','standard-estimate-caption'));
    const display=new Map(),inputs=new Map();
    for(const req of version.requirements){
      const card=node('article',null,'standard-process-row'),main=node('div',null,'standard-process-main');
      const heading=node('div',null,'standard-estimate-heading'),name=node('h5',req.name),state=node('span',null,'standard-estimate-status');
      heading.append(name,state);main.append(heading);
      const primary=node('div',null,'standard-estimate-primary'),value=node('strong',null,'standard-estimate-value'),
        valueLabel=node('span',null,'standard-estimate-label'),batch=node('span',null,'standard-estimate-batch'),decimal=node('span',null,'standard-estimate-decimal');
      primary.append(valueLabel,value,decimal,batch);main.append(primary);
      const facts=node('div',null,'standard-estimate-facts'),source=node('span',null,'standard-rate-source'),
        historicalStats=node('span',null,'standard-history-stats'),taskStats=node('span',null,'standard-history-tasks'),note=node('span',null,'standard-estimate-note');
      facts.append(source,historicalStats,taskStats,note);main.append(facts);card.append(main);
      const editing=node('details',null,'standard-process-edit'),editHeading=node('summary','Edit process estimate'),editFields=node('div',null,'requirements-grid');
      editing.append(editHeading,editFields);card.append(editing);
      const applicability=field(editFields,req.name+' applicability',{choices:[...(req.disposition==='suggested'?[['suggested','Needs review']]:[]),['included','Applicable'],['excluded','Not Applicable']],value:req.disposition});
      applicability.parentElement.firstChild.textContent='Applicability';applicability.disabled=!draft;
      const manual=req.approval?.source==='manual'&&['manual','fixed-batch'].includes(req.labor.method);
      const input=field(editFields,req.name+' estimated person-hours',{type:'number',value:manualEntries.has(req.id)?manualEntries.get(req.id):manual?req.approval.seconds/3600:''});
      input.parentElement.firstChild.textContent='Manual estimate (person-hours)';input.min='0';input.step='any';input.placeholder='Unknown';
      input.disabled=!draft||req.disposition!=='included';
      const measurementReview=node('details',null,'standard-measurement-review'),measurementHeading=node('summary','Resolve measurement confirmations'),measurementBody=node('div');
      measurementReview.append(measurementHeading,measurementBody);measurementReview.hidden=true;card.append(measurementReview);
      const historical=node('details',null,'standard-historical-estimate');
      const historicalHeading=node('summary','Historical calculation details'),historicalBody=node('div');
      historical.append(historicalHeading,historicalBody);card.append(historical);
      display.set(req.id,{card,source,state,value,valueLabel,batch,decimal,historicalStats,taskStats,note,measurementReview,measurementHeading,measurementBody,historical,historicalBody});inputs.set(req.id,input);
      input.addEventListener('input',()=>{
        if(input.value===''&&!manual&&!manualEntries.has(req.id))return;
        if(input.value===''&&!manual){manualEntries.delete(req.id);}
        else if(manual&&input.valueAsNumber===req.approval.seconds/3600){manualEntries.delete(req.id);}
        else manualEntries.set(req.id,input.value===''?null:input.valueAsNumber);
        updateSummary();
      });
      applicability.onchange=()=>{
        if(mappingDirty&&!confirm('Discard unsaved historical mapping changes?')){applicability.value=req.disposition;return;}mappingDirty=false;
        updateApplicability(req,applicability.value);
        if(req.disposition!=='included')manualEntries.delete(req.id);
        input.disabled=req.disposition!=='included';
        // Rebuild advanced controls so dependencies match the reviewed applicability.
        rerenderVersion();
      };
      const advanced=requirement(req,draft);advanced.open=false;advanced.firstElementChild.textContent='Advanced settings · '+req.name;
      editing.append(advanced);rows.append(card);
    }
    const summary=node('section',null,'requirements-card'),summaryValues=node('div'),review=node('details');
    summary.append(node('h4','Batch labor summary'),summaryValues,review);
    review.append(node('summary','Review and publication'));
    const reviewBody=node('div');review.append(reviewBody);
    let estimates=new Map(),historicalEstimates=new Map(),historicalLoaded=false,renderedVersion=version.id,renderedRevision=version.revision;
    let previewQuantity=null,previewSequence=0,quantityTimer,mappingEditor=null,measurementSaving=false;
    const savedConfig=JSON.parse(original)[0];
    function compatibleDraft(){
      return JSON.stringify([{...version.config,batchQuantity:savedConfig.batchQuantity},version.requirements])===original;
    }
    async function resolveMatching(component,unit){
      needSaved();
      if(mappingDirty)throw Error('Save your historical mapping edits before confirming a unit.');
      if(measurementSaving||busy)return;
      measurementSaving=true;workspace.inert=true;
      try{
        await window.ProductionHistoricalMapping.confirmMatching(version,component,unit);
        await refreshEstimates();
        await mappingEditor?.refresh();
        message('Historical unit confirmed. Labor estimates updated.');
      }finally{measurementSaving=false;workspace.inert=false;}
    }
    function updateSummary(){
      let known=0,knownCount=0,previewCount=0;
      const counts={complete:0,partial:0,incomplete:0,'not-applicable':0};
      const dirty=JSON.stringify([version.config,version.requirements])!==original;
      const quantity=config.batchQuantity,unitName=config.batchBasis.unit;
      const scopeKnown=Number.isFinite(quantity)&&quantity>0&&config.batchBasis.confirmed&&Boolean(unitName);
      const scopeLabel='Standard batch · '+(Number.isFinite(quantity)&&quantity>0?number(quantity):'quantity unavailable')+' '+(unitName||'unit unavailable');
      const currentPreview=compatibleDraft()&&previewQuantity===quantity;
      const labels={complete:'Complete',partial:'Partial',incomplete:'Incomplete','not-applicable':'Not Applicable'};
      for(const req of version.requirements){
        const {card,source,state,value,valueLabel,batch,decimal,historicalStats,taskStats,note,measurementReview,measurementHeading,measurementBody,historical,historicalBody}=display.get(req.id);
        const applicable=req.disposition==='included',excluded=req.disposition==='excluded';
        const pending=manualEntries.has(req.id),entered=manualEntries.get(req.id),estimate=currentPreview?estimates.get(req.id):null;
        const mapped=currentPreview?historicalEstimates.get(req.id):null;
        const contribution=mapped?.totalSeconds??mapped?.knownSeconds??null;
        const components=mapped?.components||[];
        const effectiveSource=estimate?.rateProvenance?.source||estimate?.approvedRate?.source;
        const directHistorical=components.length===0&&effectiveSource==='local_historical_task'&&req.timingTaskId&&Number.isFinite(estimate?.variableLaborSeconds)&&scopeKnown;
        const contributors=components.filter(row=>row.seconds!=null).length+(directHistorical?1:0);
        const unresolved=components.filter(row=>row.seconds==null).length;
        const withoutTiming=mapped?.counts?.withoutTiming??0,needsMeasurement=mapped?.counts?.needsMeasurement??0,otherUnresolved=mapped?.counts?.otherUnresolved??0;
        const measurementTasks=components.filter(row=>row.review?.needsMeasurement);
        const average=contribution!=null&&mapped.quantity>0?contribution/mapped.quantity:directHistorical?estimate.variableLaborSeconds/quantity:null;
        historical.hidden=!applicable;
        historicalStats.textContent='Historical average · '+(average==null?'Unavailable':number(average)+' sec/'+(mapped?.sourceBasis?.unit||unitName||'standard unit')+(mapped&&contribution!=null&&mapped.totalSeconds==null?' · known contributions':''));
        taskStats.textContent=components.length+' mapped · '+contributors+' contributing · '+withoutTiming+' without timing · '+needsMeasurement+' requiring unit confirmation'+(otherUnresolved?' · '+otherUnresolved+' other review':'');
        measurementReview.hidden=!applicable||!measurementTasks.length;
        measurementHeading.textContent='Resolve '+measurementTasks.length+' measurement '+(measurementTasks.length===1?'confirmation':'confirmations');
        measurementBody.replaceChildren();
        for(const component of measurementTasks){
          const item=node('div',null,'standard-measurement-task'),review=component.review,current=review.currentSample;
          item.append(node('strong',component.taskName),node('span',number(current.secondsPerUnit)+' sec/recorded unit · '+number(current.valid)+' observations'));
          const controls=node('div',null,'readiness-controls');
          if(review.canConfirmMatching)controls.append(action('Confirm '+component.taskName+': 1 recorded unit = 1 '+review.suggestedUnit,()=>resolveMatching(component,review.suggestedUnit)));
          controls.append(action(review.canConfirmMatching?'Use a different unit for '+component.taskName:'Review measurement for '+component.taskName,()=>mappingEditor?.focusTask(component.taskId)));
          item.append(controls);measurementBody.append(item);
        }
        historicalBody.replaceChildren();
        for(const component of components){
          const body=component.seconds==null?'Unavailable':laborDuration(component.seconds)+' per batch · '+number(component.seconds/mapped.quantity)+' sec/'+(mapped.sourceBasis?.unit||'standard unit');
          historicalBody.append(node('p',component.taskName+' · '+body+' · '+number(component.review?.currentSample?.valid??component.sample?.valid??0)+' observations'));
          for(const issue of component.issues||[])historicalBody.append(node('p',issue));
        }
        if(directHistorical)historicalBody.append(node('p','Reviewed historical timing task · '+laborDuration(estimate.variableLaborSeconds)+' per standard batch'));
        for(const issue of mapped?.issues||[])historicalBody.append(node('p',issue));
        if(!mapped)historicalBody.append(node('p',!compatibleDraft()?'Save configuration to recalculate historical labor.':historicalLoaded?'Set a standard batch quantity or wait for recalculation.':'Loading saved historical mappings…'));
        let seconds=applicable?(pending?(Number.isFinite(entered)&&entered>0?entered*3600:null):estimate?.laborSeconds??null):null;
        let provenance=seconds!=null?(pending?'Manual estimate · unsaved':estimate?.rateProvenance?.label||req.approval?.name||'Approved estimate'):'Unavailable';
        let partial=false;
        if(applicable&&seconds==null&&!pending&&contribution!=null){
          seconds=contribution;partial=mapped.totalSeconds==null;previewCount++;
          provenance=(contributors>1?'Combined historical':'Historical')+(partial?' · known subtotal':' · pending approval');
        }
        if(applicable&&!pending&&['mapped_historical_estimate','mapped'].includes(effectiveSource)&&mapped&&mapped.totalSeconds==null){
          // Keep the approved forecast intact while showing the currently reviewed mapping's known subtotal.
          if(estimate?.laborSeconds!=null)historicalBody.append(node('p','Previously approved forecast · '+laborDuration(estimate.laborSeconds)));
          seconds=contribution;partial=contribution!=null;if(partial)previewCount++;provenance=contribution!=null?'Combined historical · known subtotal':'Historical · current mapping unresolved';
        }
        if(seconds!=null&&!pending&&['mapped_historical_estimate','mapped'].includes(effectiveSource)&&!partial&&contributors>1)provenance='Combined historical · approved estimate';
        if(seconds!=null&&!scopeKnown)partial=true;
        const status=excluded?'not-applicable':seconds==null?'incomplete':partial?'partial':'complete';
        counts[status]++;
        card.dataset.estimateStatus=status;state.dataset.estimateStatus=status;state.textContent=labels[status];
        source.textContent='Source · '+(excluded?'—':provenance);
        valueLabel.textContent=excluded?'Process excluded':partial?'Known labor per standard batch':'Estimated labor per standard batch';
        value.textContent=excluded?'—':laborDuration(seconds);
        decimal.textContent=seconds==null?'':hoursLabel(seconds);
        batch.textContent=scopeLabel;
        note.textContent=excluded?'':!scopeKnown?'Confirm standard quantity and measurement unit.':!compatibleDraft()&&!pending?'Save configuration to recalculate.':!currentPreview&&!pending?'Recalculating saved estimates…':
          status==='partial'?(mapped?.issues?.[0]||'Additional labor components remain unresolved.'):
          status==='incomplete'?(req.disposition==='suggested'?'Review process applicability.':mapped?.issues?.[0]||estimate?.issues?.[0]||'No usable labor estimate.'):'';
        if((status==='partial'||status==='incomplete')&&unresolved>0&&currentPreview){
          const explanations=[];
          if(needsMeasurement)explanations.push('Confirm the recorded unit for '+needsMeasurement+' '+(needsMeasurement===1?'task':'tasks')+' below.');
          if(withoutTiming)explanations.push(withoutTiming+' '+(withoutTiming===1?'task has':'tasks have')+' no usable timing; use a reviewed manual estimate or collect future timing data.');
          if(otherUnresolved)explanations.push(otherUnresolved+' '+(otherUnresolved===1?'task needs':'tasks need')+' an evidence or distinct-labor review in the historical details.');
          note.textContent=explanations.join(' ');
        }
        if(seconds!=null){known+=seconds;knownCount++;}
        inputs.get(req.id).placeholder=seconds==null?'Unknown':number(seconds/3600);
      }
      const incomplete=counts.partial+counts.incomplete;
      const summaryGrid=node('div',null,'standard-batch-estimate-grid');
      for(const [label,seconds] of [['Known labor subtotal',knownCount?known:null],['Complete batch estimate',knownCount&&!incomplete?known:null]]){
        const cell=node('div',null,'standard-batch-estimate-metric');
        cell.append(node('span',label),node('strong',laborDuration(seconds)),node('small',seconds==null?'':hoursLabel(seconds)));
        summaryGrid.append(cell);
      }
      const countRow=node('div',null,'standard-estimate-counts');
      for(const status of Object.keys(counts)){
        const badge=node('span',counts[status]+' '+labels[status],'standard-estimate-status');
        badge.dataset.estimateStatus=status;countRow.append(badge);
      }
      summaryValues.replaceChildren(node('p',scopeLabel),summaryGrid,countRow);
      if(previewCount)summaryValues.append(node('p','Includes unapproved historical estimates.'));
      if(dirty&&compatibleDraft())summaryValues.append(node('p','Unsaved batch quantity preview.'));
      reviewBody.replaceChildren();
      if(hasEdits())reviewBody.append(node('p','Save the reviewed configuration to refresh publication checks.'));
      else{
        if(version.review.errors.length)reviewBody.append(node('h5','Publication issues'),list(version.review.errors));
        if(version.review.forecast.length)reviewBody.append(node('h5','Forecast gaps'),list(version.review.forecast));
        if(!version.review.errors.length)reviewBody.append(node('p','Configuration is ready for publication.'));
      }
      if(draft)reviewBody.append(action('Publish Profile',async()=>{
        needSaved();
        if(mappingDirty)throw Error('Save historical mapping changes before publishing.');
        if(version.review.errors.length)throw Error('Resolve the publication review before publishing.');
        if(!confirm(version.review.forecastReady?'Publish this reviewed profile?':'Publish this reviewed process with the displayed estimate gaps?'))return;
        await refresh(await write('/versions/'+version.id+'/publish',{revision:version.revision,reason:'Administrator published the reviewed production process configuration.'}));
      }));
    }
    grid.addEventListener('input',()=>updateSummary());
    rows.addEventListener('change',()=>updateSummary());
    advancedFields.addEventListener('change',()=>updateSummary());
    if(draft){
      const controls=node('div',null,'readiness-controls');
      controls.append(action('Save Draft',async()=>{
        const currentUnit=unit.value==='other'?(other.value.trim()?'other: '+other.value.trim().toLowerCase():null):unit.value||null;
        if(currentUnit&&(!config.batchBasis.confirmed||config.batchBasis.unit!==currentUnit))inheritBasis(currentUnit,config.batchBasis.unit);
        else if(currentUnit)inheritBasis(currentUnit,currentUnit);
        if(mappingDirty&&!confirm('Save configuration and discard unsaved historical mappings?'))return;mappingDirty=false;await saveStandardDraft();
      }),action('Review publication',()=>{review.open=true;review.scrollIntoView({block:'nearest'});}));
      settings.append(controls,node('p','Saving confirms the selected applicability and routine matching-unit conversions. Estimates may remain unknown.'));
    }
    workspace.append(rows,summary);
    updateSummary();
    async function refreshEstimates(){
      if(!rows.isConnected||version?.id!==renderedVersion||version.revision!==renderedRevision)return;
      const quantity=config.batchQuantity,sequence=++previewSequence;
      if(!compatibleDraft()||!Number.isFinite(quantity)||quantity<=0||quantity>1e12){updateSummary();return;}
      const [forecastValue,historicalValue]=await Promise.all([
        api('/versions/'+renderedVersion+'/configuration-preview?quantity='+encodeURIComponent(quantity)),
        api('/admin/historical-task-mapping/'+version.item_id+'/draft-preview',{method:'POST',body:{versionId:renderedVersion,proposals:[],quantity}})
      ]);
      if(sequence!==previewSequence||version?.id!==renderedVersion||version.revision!==renderedRevision||!rows.isConnected||config.batchQuantity!==quantity||!compatibleDraft())return;
      estimates=new Map(forecastValue.rows.map(row=>[row.id,row]));
      historicalEstimates=new Map(historicalValue.processes.map(row=>[row.requirementId,row]));
      historicalLoaded=true;previewQuantity=quantity;updateSummary();
    }
    const requestRefresh=()=>refreshEstimates().catch(error=>{if(rows.isConnected)message(error.message);});
    const quantityInput=grid.querySelector('[aria-label="Standard batch quantity"]');
    quantityInput.addEventListener('input',()=>{clearTimeout(quantityTimer);quantityTimer=setTimeout(requestRefresh,250);});
    requestRefresh();
    mappingEditor=window.ProductionHistoricalMapping?.mount(workspace,version,refresh,{needSaved,onDirty:value=>{mappingDirty=value;},onSaved:requestRefresh});
    if(version.status==='published')workspace.append(transitionPanel(version));
    const history=node('details');history.append(node('summary','Forecasts, archive and audit history'),versionActions(draft,{hidePublish:true}));workspace.append(history);
  }
  function renderVersion() {
    if(version.config.standardized){renderStandardVersion();return;}
    const draft = version.status === 'draft';
    const settings = node('section', null, 'requirements-card');
    const review = version.review;
    settings.append(node('h4','Version ' + version.version + ' · ' + version.status));
    settings.append(node('p', 'Confirmed requirements · ' + number(review.confirmedCount) + ' | Approved labor · ' + number(review.approved) +
      ' | Missing rates · ' + number(review.missingRates) + ' | Missing conversions · ' + number(review.missingConversions) +
      ' | Unresolved bases · ' + number(review.missingBases) + ' | Outstanding reviews · ' + number(review.pendingReview)));
    const validation = node('details');
    validation.open = review.errors.length > 0;
    validation.append(node('summary','Publication and Forecast Review'),
      node('p', review.forecastReady ? 'Configuration is complete for future forecasting.' :
        review.errors.length ? 'Resolve these issues before publication.' : 'The process can be published with forecast gaps.'));
    if (review.errors.length) validation.append(list(review.errors));
    if (review.forecast.length) validation.append(node('p','Forecast gaps'),list(review.forecast));
    settings.append(validation);
    const grid = node('fieldset',null,'requirements-grid');
    grid.disabled = !draft;
    const value = version.config;
    edit(grid,value,'batchQuantity','Standard batch quantity',{type:'number'});
    edit(grid,value,'effectiveDate','Effective date',{type:'date'});
    basisFields(grid,'Scheduled batch quantity basis',value.batchBasis);
    basisFields(grid,'Actual batch output basis',value.outputBasis);
    edit(grid,value,'notes','Profile notes',{type:'textarea'});
    edit(grid,value,'processConfirmed','Confirm the complete manufacturing requirement set',{type:'checkbox'});
    edit(grid,value,'processReview','Process review reason',{type:'textarea'});
    settings.append(grid);
    const controls = node('div',null,'readiness-controls');
    if (draft) {
      if(!version.config.standardized)controls.append(action('Add Requirement', () => {
        version.requirements.push({ id:crypto.randomUUID(), name:'', phase:'Other or Unclassified', designation:'required',
          disposition:'suggested', taskBasis:emptyBasis(), timingBasis:emptyBasis(), outputBasis:emptyBasis(), labor:{} });
        rerenderVersion();
      }));
      controls.append(action('Save Draft', async () => {
        await refresh(await write('/versions/' + version.id, { revision:version.revision,config:version.config,requirements:version.requirements },'PUT'));
      }));
    }
    settings.append(controls);
    workspace.append(settings);
    if (draft) workspace.append(bulkPanel());
    const groups = node('section',null,'requirements-card');
    groups.append(node('h4','Manufacturing Requirements'));
    if (!version.requirements.length) groups.append(node('p','No requirements saved.'));
    for (const phase of data.options.phases) {
      const rows = version.requirements.filter(req => req.phase === phase);
      if (!rows.length) continue;
      groups.append(node('h5',phase), ...rows.map(req => requirement(req,draft)));
    }
    workspace.append(groups, versionActions(draft));
  }
  function rerenderVersion(openRequirement) {
    if(mappingDirty&&!confirm('Discard unsaved historical mapping changes?'))return;
    mappingDirty=false;
    while (workspace.children.length > 1) workspace.lastElementChild.remove();
    renderVersion();
    if (openRequirement) {
      const detail = workspace.querySelector('[data-requirement-id="' + openRequirement + '"]');
      if (detail) {detail.open=true;if(detail.parentElement?.classList.contains('standard-process-edit'))detail.parentElement.open=true;}
    }
  }
  function requirement(req, draft) {
    const section = node('details',null,'requirement-detail');
    section.dataset.requirementId = req.id;
    section.open = Boolean(selectedTask && (req.taskId === selectedTask || req.timingTaskId === selectedTask));
    section.append(node('summary',(req.name || 'New requirement') + ' · ' + (req.processKey&&req.disposition==='excluded'?'Not Applicable':req.disposition) + (req.approval ? ' · Approved labor' : '')));
    if (req.provenance?.length) section.append(node('p','Sources · ' + req.provenance.join(' · ')));
    if (req.mappingIssues?.length) section.append(list(req.mappingIssues));
    if (req.diagnosticWarnings?.length) section.append(node('p','Warnings at draft import'),list(req.diagnosticWarnings));
    if (req.copiedRate) section.append(node('p','Copied evidence for review · ' + req.copiedRate.name + ' · ' + number(req.copiedRate.seconds) + ' seconds'));
    const grid = node('fieldset',null,'requirements-grid');
    grid.disabled = !draft;
    if(req.processKey){
      grid.append(node('p','Permanent standardized process · '+req.name));
      edit(grid,req,'disposition','Process applicability',{choices:[['suggested','Needs review'],['included','Applicable'],['excluded','Not Applicable']]});
      for(const other of version.requirements.filter(row=>row.processKey!==req.processKey&&row.processKey!=='finalCountEnteredMetrc')){
        const existing=req.processDependencies.find(dep=>dep.key===other.processKey);
        const use=field(grid,'Prerequisite · '+other.name,{type:'checkbox',value:Boolean(existing)});
        const wait=field(grid,'Wait hours after '+other.name,{type:'number',value:existing?.waitHours??0});
        function update(){req.processDependencies=req.processDependencies.filter(dep=>dep.key!==other.processKey);if(use.checked)req.processDependencies.push({key:other.processKey,waitHours:Number(wait.value)||0});}
        use.onchange=wait.onchange=update;
      }
      edit(grid,req,'schedulingNote','Process scheduling requirements',{type:'textarea'});
    }else{
      edit(grid,req,'name','Requirement name');
      edit(grid,req,'phase','Production phase',{choices:options(data.options.phases)});
      edit(grid,req,'taskId','Operational catalog task',{choices:taskOptions(),task:true});
      edit(grid,req,'timingTaskId','Historical timing task',{choices:taskOptions(),task:true});
      edit(grid,req,'designation','Applicability',{choices:options(['required','optional','conditional'])});
      edit(grid,req,'condition','Condition for applying this requirement');
      edit(grid,req,'alternative','Alternative method group');
      edit(grid,req,'disposition','Review disposition',{choices:options(['suggested','included','excluded'])});
    }
    edit(grid,req,'reviewed','I reviewed this requirement, mappings and diagnostic warnings',{type:'checkbox'});
    edit(grid,req,'reviewNote','Requirement review reason',{type:'textarea'});
    edit(grid,req,'notes','Requirement notes',{type:'textarea'});
    basisFields(grid,'Required task quantity basis',req.taskBasis);
    basisFields(grid,'Historical timing or manual rate quantity basis',req.timingBasis);
    basisFields(grid,'Finished output basis',req.outputBasis);
    conversionFields(grid,'Scheduled quantity to task quantity',req,'scheduleConversion');
    conversionFields(grid,'Task quantity to historical rate quantity',req,'timingConversion');
    edit(grid,req.labor,'method','Labor estimation method',{choices:[['','Unresolved'],...Object.entries(laborLabels)]});
    edit(grid,req.labor,'setupSeconds','Setup labor seconds',{type:'number'});
    edit(grid,req.labor,'waitingSeconds','Independent waiting seconds',{type:'number'});
    field(grid,'Unavailable rate status',{value:req.rateState || 'pending',
      choices:[['pending',req.approval ? 'Keep approval' : 'Awaiting approval'],['unresolved','Explicitly unresolved']],
      onChange:value => { req.rateState = value; }});
    edit(grid,req,'unresolvedReason','Reason the rate remains unresolved',{type:'textarea'});
    section.append(grid);
    section.append(groupedOutput(req,draft));
    if (draft && !req.processKey) {
      const movement = node('div',null,'readiness-controls');
      function move(direction) {
        const index = version.requirements.indexOf(req);
        const next = index + direction;
        if (next < 0 || next >= version.requirements.length) return;
        [version.requirements[index],version.requirements[next]] = [version.requirements[next],version.requirements[index]];
        rerenderVersion();
      }
      movement.append(action('Earlier in Sequence',() => move(-1)),action('Later in Sequence',() => move(1)));
      if (!req.provenance) movement.append(action('Discard Unsaved Requirement',() => {
        version.requirements.splice(version.requirements.indexOf(req),1);
        rerenderVersion();
      }));
      section.append(movement);
    }
    if (req.approval) {
      const evidence = node('details');
      evidence.append(node('summary','Approved Labor Evidence'),
        node('p',req.approval.name + ' · ' + number(req.approval.seconds) + ' seconds · ' + (req.approval.basis || req.approval.mode)),
        node('p',req.approval.approvedAt + ' · ' + req.approval.reason), sample(req.approval));
      section.append(evidence);
    }
    if (req.provenance) section.append(previewPanel(req));
    if (draft && req.provenance) {
      const rates = approvalPanel(req);
      if (section.open && selectedTask) rates.open = true;
      section.append(rates);
    }
    return section;
  }

  const pieces = {unit:'piece',confirmed:true};
  function groupedOutput(req,draft) {
    const details = node('details'), grid = node('fieldset',null,'requirements-grid');
    grid.disabled = !draft;
    details.append(node('summary','Individual Units, Finished Output, and Packaging'),grid);
    edit(grid,req,'handledPieceLabor','Use individual pieces handled for labor',{type:'checkbox'});
    conversionFields(grid,'Scheduled quantity to individual pieces handled',req,'handledConversion',
      () => [version.config.batchBasis,pieces]);
    field(grid,'Finished output input',{value:req.outputSource || 'task',
      choices:[['task','Task work quantity'],['handled','Individual pieces handled']],onChange:value => { req.outputSource = value; }});
    conversionFields(grid,'Finished output conversion',req,'outputConversion',
      () => [req.outputSource === 'handled' ? pieces : req.taskBasis,req.outputBasis]);
    const work = data.groupingSuggestions?.[req.taskId], timing = data.groupingSuggestions?.[req.timingTaskId];
    const hint = req.taskId && req.timingTaskId
      ? work && timing && work.operation === timing.operation && work.groupSize === timing.groupSize && work
      : work || timing;
    if (draft && hint) {
      details.prepend(node('p',hint.operation + ' labor uses pieces handled. Review the suggested group size of ' + hint.groupSize + '.'));
      details.append(action('Fill Individual-Piece Labor Suggestion', () => {
        if (!window.confirm('Replace the quantity and conversion fields on this draft requirement with an unconfirmed suggestion?')) return;
        req.handledPieceLabor = false;
        req.taskBasis = {unit:'piece',confirmed:false};
        req.timingBasis = {unit:'piece',confirmed:false};
        req.outputBasis = {unit:hint.outputBasis,confirmed:false};
        req.timingConversion = null;
        req.handledConversion = null;
        req.scheduleConversion = version.config.batchBasis.unit === 'piece'
          ? {method:'unit',factor:1,rounding:'exact',confirmed:false} : null;
        req.outputSource = 'handled';
        req.outputConversion = {method:'group',factor:hint.groupSize,rounding:'down',confirmed:false};
        rerenderVersion(req.id);
        const open = workspace.querySelector('[data-requirement-id="' + req.id + '"] .grouped-output');
        if (open) open.open = true;
      }));
    }
    details.className = 'grouped-output';
    for (const material of req.packagingMaterials || []) {
      const row = node('fieldset',null,'requirements-grid');
      row.disabled = !draft;
      row.append(node('legend','Packaging material'));
      edit(row,material,'name','Material name');
      basisFields(row,'Material quantity basis',material.basis);
      conversionFields(row,'Finished output to material quantity',material,'conversion',() => [req.outputBasis,material.basis]);
      if (draft) row.append(action('Remove Packaging Material',() => {
        req.packagingMaterials = req.packagingMaterials.filter(entry => entry !== material);
        rerenderVersion(req.id);
        workspace.querySelector('[data-requirement-id="' + req.id + '"] .grouped-output').open = true;
      }));
      details.append(row);
    }
    if (draft) details.append(action('Add Packaging Material',() => {
      (req.packagingMaterials ||= []).push({name:'',basis:emptyBasis(),conversion:null});
      rerenderVersion(req.id);
      workspace.querySelector('[data-requirement-id="' + req.id + '"] .grouped-output').open = true;
    }));
    return details;
  }

  function sample(rate) {
    const row = rate.sample;
    const details = node('div');
    if (row) {
      details.append(node('p','Observations · ' + number(row.batchCount ?? row.valid ?? row.entries) + ' | Recorded seconds · ' +
        number(row.personSeconds ?? row.seconds ?? row.total_duration_seconds) + ' | Recorded quantity · ' + number(row.quantity ?? row.total_quantity)));
      if (row.first || row.last) details.append(node('p','Observation dates · ' + [row.first,row.last].filter(Boolean).join(' to ')));
      if (row.products?.length) details.append(node('p','Included products · ' + row.products.join(', ')));
      if (row.source_file_name) details.append(node('p','Reference · ' + row.source_file_name + ' · ' + (row.imported_at || 'Import date unavailable')));
    }
    if (rate.from || rate.to) details.append(node('p','Requested date range · ' + (rate.from || 'No start') + ' to ' + (rate.to || 'No end')));
    details.append(node('p',rate.eligibility));
    if (rate.warnings?.length) details.append(list(rate.warnings));
    if (rate.acknowledgment) details.append(node('p','Warning review · ' + rate.acknowledgment));
    return details;
  }
  function previewPanel(req) {
    const details = node('details');
    details.append(node('summary','Preview This Requirement'));
    const grid = node('div',null,'requirements-grid');
    const batch = field(grid,'Example scheduled quantity',{type:'number',value:version.config.batchQuantity});
    const count = field(grid,'Example number of occurrences',{type:'number',value:1});
    const result = node('div');
    result.setAttribute('role','status');
    details.append(grid,action('Calculate Preview', async () => {
      needSaved();
      const value = await api('/versions/' + version.id + '/preview',{method:'POST',
        body:{ requirementId:req.id,batchQuantity:batch.valueAsNumber,occurrences:count.valueAsNumber }});
      result.replaceChildren(estimateDetails(value));
    }),result);
    return details;
  }

  function estimateDetails(value) {
    const grouping = value.outputConversion;
    const unit = (quantity,basis) => number(quantity) + (basis ? ' ' + basis : '');
    const approval = value.approvedRate;
    const rows = [
      'Task quantity · ' + unit(value.taskQuantity,value.taskBasis),
      'Individual pieces handled · ' + number(value.handledPieces),
      'Labor calculation quantity · ' + unit(value.laborQuantity,value.laborBasis),
      'Finished output · ' + unit(value.finishedOutputQuantity,value.finishedOutputBasis),
      ...(grouping ? ['Output conversion · ' + (grouping.method === 'group' ? 'One output unit per ' + number(grouping.factor) : conversionLabels[grouping.method] + ' ' + number(grouping.factor))
        + ' · Rounding ' + grouping.rounding + (grouping.confirmed ? '' : ' · Unconfirmed')] : []),
      ...(value.rateProvenance?['Rate source · '+(value.rateProvenance.label||value.rateProvenance.source.replaceAll('_',' ')),...(value.rateProvenance.calculatedAt?['Rate calculated · '+value.rateProvenance.calculatedAt]:[])]:[]),
      'Approved rate · ' + (approval ? number(approval.seconds) + ' seconds per ' + (approval.basis || value.laborBasis || approval.mode) : 'Unavailable'),
      'Estimated labor · ' + (value.laborSeconds == null ? 'Unresolved' : number(value.laborSeconds) + ' seconds · ' + number(value.personHours) + ' person-hours'),
      'Waiting time · ' + number(value.waitingSeconds) + (value.waitingSeconds == null ? '' : ' seconds'),
      ...value.packagingMaterials.map(material => material.name + ' · ' + unit(material.quantity,material.basis)),
      ...(value.mappedContributions||[]).map(component=>component.taskName+' · '+number(component.quantity)+' '+component.timingBasis.unit+' · '+number(component.seconds)+' person-seconds'),
      ...value.issues
    ];
    return list(rows);
  }

  function batchForecast() {
    const box = node('details'), inputs = node('div',null,'requirements-grid'), result = node('div');
    result.setAttribute('role','status');
    box.append(node('summary','Preview Batch Labor Forecast'),inputs);
    const current = version;
    const quantity = field(inputs,'Hypothetical scheduled batch quantity',{type:'number',value:current.config.batchQuantity});
    const choices = new Map(), counts = new Map();
    for (const req of current.requirements.filter(row => row.disposition === 'included')) {
      if (req.designation !== 'required') choices.set(req.id,field(inputs,req.name + (req.condition ? ' · ' + req.condition : ''),{
        choices:[['','Undecided'],['apply','Include'],['skip','Exclude']]
      }));
      if (req.labor.method === 'fixed-occurrence') counts.set(req.id,field(inputs,'Occurrences · ' + req.name,{type:'number'}));
    }
    const decisions = () => ({
      apply:[...choices].filter(([,control]) => control.value === 'apply').map(([id]) => id),
      skip:[...choices].filter(([,control]) => control.value === 'skip').map(([id]) => id),
      occurrences:Object.fromEntries([...counts].filter(([,control]) => control.value !== '').map(([id,control]) => [id,control.valueAsNumber]))
    });
    box.append(action('Calculate Batch Forecast',async () => {
      const value = await api('/versions/' + current.id + '/forecast-preview',{method:'POST',body:{
        batchQuantity:quantity.valueAsNumber, ...decisions()
      }});
      result.replaceChildren(node('p','Hypothetical preview'),renderForecast(value));
    }),result);
    const area = node('div');
    const saved = savedForecasts(current,decisions);
    saved.addEventListener('toggle',() => { if (saved.open) box.open = false; });
    box.addEventListener('toggle',() => { if (box.open) saved.open = false; });
    area.append(box,saved);
    return area;
  }
  function renderForecast(value) {
    const hours = seconds => seconds == null ? 'Unresolved' : number(seconds / 3600) + ' person-hours';
    const section = node('div');
    section.append(node('p',value.totalLaborSeconds == null ? 'Batch labor is unresolved. Known labor subtotal · ' + hours(value.knownLaborSeconds)
      : 'Estimated batch labor · ' + hours(value.totalLaborSeconds)));
    if ((value.processTotals||value.phaseTotals).length) section.append(list((value.processTotals||value.phaseTotals).map(row => row.phase + ' · ' +
      (row.totalLaborSeconds == null ? 'Incomplete · Known subtotal ' + hours(row.knownLaborSeconds) : hours(row.totalLaborSeconds)))));
    if (value.warnings.length) section.append(list(value.warnings));
    for (const row of value.rows) section.append(node('h5',row.name),estimateDetails(row));
    return section;
  }
  function savedForecasts(current, decisions) {
    const box = node('details'), content = node('div');
    const endpoint = '/admin/production-forecasts';
    box.append(node('summary','Saved Production Batch Forecasts'), content);
    let inspected, selection = 0;
    const batch = field(content,'Existing production batch',{choices:[['','Choose a permanent batch']]});
    const id = field(content,'Or enter a permanent batch ID');
    const history = node('div'), savePanel = node('div');
    batch.onchange = () => {
      ++selection;
      id.value = batch.value;
      inspected = null;
      history.replaceChildren();
      savePanel.replaceChildren();
      if (batch.value) inspect(batch.value).catch(error => message(error.message));
    };
    id.oninput = () => { ++selection; inspected = null; history.replaceChildren(); savePanel.replaceChildren(); };
    async function inspect(batchId) {
      const request = ++selection;
      const value = await api(endpoint + '/batches/' + encodeURIComponent(batchId));
      if (request !== selection) return;
      inspected = value;
      history.replaceChildren();
      savePanel.replaceChildren();
      if (value.batch) history.append(node('p',value.batch.label + ' · ' + value.batch.date +
        ' · Current scheduled quantity ' + number(value.batch.quantity)));
      else history.append(node('p','The current batch or its product mapping could not be resolved.'));
      if (!value.snapshots.length) history.append(node('p','No saved forecasts for this batch.'));
      for (const entry of value.snapshots) {
        const record = node('details');
        record.append(node('summary',(entry.previous_id ? 'Revision ' + entry.revision : 'Original forecast') + ' · ' + entry.purpose),
          node('p',entry.created_at + ' · Profile v' + entry.estimate.version + ' · Engine ' + entry.engine_version),
          node('p','Scheduled quantity · ' + number(entry.estimate.scheduledQuantity) + ' ' + entry.scheduledBasis +
            ' · Calendar date when saved ' + entry.batch.date),
          renderForecast(entry.estimate));
        if (entry.reviewNeeded) record.append(node('p','The current batch quantity or product differs, or the batch is unavailable. Review whether a revised forecast is needed.'));
        history.append(record);
      }
      if (!value.batch || value.batch.itemId !== current.item_id || current.status !== 'published') return;
      const purpose = field(savePanel,'Forecast purpose');
      const confirmed = field(savePanel,'Use published profile v' + current.version + ' and confirm the scheduled basis is ' + current.config.batchBasis.unit,{type:'checkbox'});
      savePanel.append(action(value.snapshots.length ? 'Save Revised Forecast' : 'Save Original Forecast',async () => {
        if (!confirmed.checked) throw new Error('Explicitly confirm this published profile version and scheduled quantity basis.');
        const selected = inspected;
        if (!selected?.batch) throw new Error('Inspect the current batch before saving.');
        const inputs=decisions();
        const calculated=await api(url+'/versions/'+current.id+'/forecast-preview',{method:'POST',body:{batchQuantity:selected.batch.quantity,...inputs}});
        if(calculated.rateResolutionRevision&&!confirm('Save the forecast with the current resolved remote average evidence?'))return;
        const result = await write(endpoint + '/batches/' + selected.batch.id,{
          versionId:current.id,basis:current.config.batchBasis.unit,batchState:selected.batch.state,
          previousId:selected.snapshots[0]?.id ?? null,purpose:purpose.value,...inputs,rateResolutionRevision:calculated.rateResolutionRevision
        });
        if (result) await inspect(selected.batch.id);
      }));
    }
    content.append(action('Inspect Batch Forecast History',() => inspect(id.value.trim())),history,savePanel);
    box.addEventListener('toggle',async () => {
      if (!box.open || batch.options.length > 1) return;
      try {
        const list = await api(endpoint + '/items/' + current.item_id + '/batches');
        if (!list.length) message('No mapped calendar batches found for this product.');
        for (const row of list) batch.add(new Option(row.date + ' · ' + row.label + ' · ' + number(row.quantity) + ' · ' + row.id,row.id));
      } catch (error) { message(error.message); }
    });
    return box;
  }
  function approvalPanel(req) {
    const section = node('details'), rates = node('div');
    section.append(node('summary','Review and Approve a Rate'));
    const grid = node('div',null,'requirements-grid');
    const from = field(grid,'Historical work date from',{type:'date'});
    const to = field(grid,'Historical work date through',{type:'date'});
    const reason = field(grid,'Approval reason',{type:'textarea'});
    const acknowledged = field(grid,'I reviewed the source and mapping warnings',{type:'checkbox'});
    const acknowledgment = field(grid,'Warning acknowledgment or resolution',{type:'textarea'});
    const manual = node('div',null,'requirements-grid');
    const seconds = field(manual,'Manual seconds',{type:'number'});
    const estimate = field(manual,'This manual rate is an estimate',{type:'checkbox'});
    const manualBasis = ['quantity','setup-plus-quantity'].includes(req.labor.method) ? 'Seconds per confirmed rate unit' : 'Seconds per batch or occurrence, according to the labor method';
    manual.append(node('p',manualBasis));
    function approve(body) {
      needSaved();
      return write('/versions/' + version.id + '/approve',{ revision:version.revision,requirementId:req.id,
        reason:reason.value,acknowledged:acknowledged.checked,acknowledgment:acknowledgment.value,...body }).then(refresh);
    }
    section.append(grid,action('Load Historical Rate Candidates', async () => {
      needSaved();
      if (!req.timingTaskId) throw new Error('Select and save the historical timing task first.');
      const dates = { from:from.value || null,to:to.value || null };
      rates.replaceChildren(node('p','Loading candidate evidence…'));
      try {
        const result = await api('/items/' + version.item_id + '/rates/' + req.timingTaskId + '?' +
          new URLSearchParams(Object.entries(dates).filter(([,value]) => value)));
        rates.replaceChildren();
        if (!result.length) rates.append(node('p','No usable candidate rates for this task and date range.'));
        for (const rate of result) {
          const card = node('article',null,'requirements-card');
          card.append(node('h5',rate.name + ' · ' + number(rate.seconds) + ' seconds per recorded unit'),
            sample(rate),action('Approve ' + rate.name,() => approve({source:rate.source,token:rate.token,...dates})));
          rates.append(card);
        }
      } catch(error) { rates.replaceChildren(node('p',error.message)); }
    }),rates,node('h5','Manual Estimate'),manual,
    action('Approve Manual Estimate', () => approve({source:'manual',seconds:seconds.valueAsNumber,estimate:estimate.checked})));
    return section;
  }
  function bulkPanel() {
    const details = node('details');
    details.append(node('summary','Bulk Configure Unconfirmed Task Bases'));
    const candidates = version.requirements.filter(req => !req.taskBasis.confirmed && !req.approval);
    const eligible = new Set();
    if (!candidates.length) {
      details.append(node('p','No requirements have an unconfirmed task basis eligible for a bulk change.'));
      return details;
    }
    for (const row of candidates) field(details,row.name || 'New requirement',{type:'checkbox',
      onChange:value => { if (value) eligible.add(row.id); else eligible.delete(row.id); }});
    const basis = emptyBasis(), result = node('div');
    basisFields(details,'Shared required task basis',basis);
    details.append(action('Preview Bulk Change',() => {
      if (!basis.unit || !basis.confirmed || !eligible.size) throw new Error('Select requirements and confirm the shared basis.');
      const selected = candidates.filter(row => eligible.has(row.id));
      const unit = basis.unit;
      result.replaceChildren(node('p','Set required task basis to ' + unit + ' for:'),list(selected.map(req => req.name)),
        action('Apply to Draft',() => {
          for (const req of selected) if (!req.taskBasis.confirmed && !req.approval) req.taskBasis = {unit,confirmed:true};
          rerenderVersion();
          message('Bulk change applied to the editable draft. Save Draft to store it.');
        }));
    }),result);
    return details;
  }
  function versionActions(draft,{hidePublish=false}={}) {
    const section = node('section',null,'requirements-card');
    if (version.published_at) section.append(batchForecast());
    if (version.status !== 'archived') {
      const reason = field(section,'Publication or archive reason',{type:'textarea'});
      const controls = node('div',null,'readiness-controls');
      if (draft&&!hidePublish) controls.append(action('Publish Profile',async () => {
        needSaved();
        if (version.review.errors.length) throw new Error('Resolve the publication review before publishing.');
        const summary = version.review.forecastReady ? 'Publish this profile version?' : 'Publish this process with the displayed forecast gaps?';
        if (!window.confirm(summary)) return;
        await refresh(await write('/versions/' + version.id + '/publish',{revision:version.revision,reason:reason.value}));
      }));
      controls.append(action('Archive Version',async () => {
        needSaved();
        if (!window.confirm('Archive this profile version? Its history will remain available.')) return;
        await refresh(await write('/versions/' + version.id + '/archive',{revision:version.revision,reason:reason.value}));
      }));
      section.append(controls);
    }
    const audit = node('details');
    audit.append(node('summary','Publication and Approval History'));
    audit.addEventListener('toggle', async () => {
      if (!audit.open || audit.children.length > 1) return;
      const content = status();
      audit.append(content);
      try {
        const rows = await api('/versions/' + version.id + '/audit');
        content.remove();
        if (!rows.length) audit.append(node('p','No recorded changes.'));
        for (const row of rows) {
          const entry = node('article');
          entry.append(node('p',row.action + ' · Revision ' + row.revision + ' · ' + row.recorded_at + ' · ' + row.actor +
            (row.reason ? ' · ' + row.reason : '')));
          if (row.evidence?.approved) entry.append(sample(row.evidence.approved));
          audit.append(entry);
        }
      } catch (error) { content.textContent = error.message; }
    });
    section.append(audit);
    return section;
  }
  async function open(itemId, taskId) {
    try {
      if (itemId && itemId !== item?.id && (!canLeave() || busy)) return;
      message('Loading production requirements…');
      await load();
      const target=data.items.find(row=>row.id===Number(itemId||item?.id));
      if(target&&((itemId!=null&&Number(itemId)!==item?.id)||(!hasEdits()&&!mappingDirty)))await selectProduct(target,null,taskId);
      message('');
    } catch(error) { message(error.message); }
  }
  return { open, estimateDetails, sample };
})();
