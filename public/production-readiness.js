window.ProductionReadiness = (() => {
  const path = '/admin/production-readiness';
  const panel = document.getElementById('productionReadinessPanel');
  const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
  const format = value => value == null ? 'Unavailable' : number.format(value);
  const node = (type, text, className) => {
    const element = document.createElement(type);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const action = (text, handler) => {
    const button = node('button', text);
    button.type = 'button';
    button.onclick = handler;
    return button;
  };
  const list = values => {
    const ul = node('ul');
    for (const value of values) ul.append(node('li', value));
    return ul;
  };
  function disclosure(caption, fill) {
    const details = node('details');
    details.append(node('summary', caption));
    details.addEventListener('toggle', () => { if (details.open && details.children.length === 1) fill(details); });
    return details;
  }
  function table(headings, rows) {
    const wrapper = node('div', null, 'readiness-table');
    wrapper.tabIndex = 0;
    wrapper.setAttribute('role', 'region');
    wrapper.setAttribute('aria-label', headings[0] + ' table');
    const table = node('table'), head = node('thead'), body = node('tbody');
    const header = node('tr');
    for (const text of headings) { const cell = node('th', text); cell.scope = 'col'; header.append(cell); }
    head.append(header);
    for (const row of rows) {
      const line = node('tr');
      row.forEach((value, index) => {
        const cell = node(index === 0 ? 'th' : 'td');
        if (index === 0) cell.scope = 'row';
        cell.append(value instanceof Node ? value : document.createTextNode(value ?? ''));
        line.append(cell);
      });
      body.append(line);
    }
    table.append(head, body);
    wrapper.append(table);
    return wrapper;
  }

  const form = node('form', null, 'readiness-filters');
  const status = node('p'), content = node('div');
  const exportLink = node('a', 'Export filtered CSV');
  exportLink.hidden = true;
  status.setAttribute('role', 'status');
  let page = 1, loaded = false, activeRequest;
  function field(label, name, type, choices) {
    const wrap = node('label', label), input = node(choices ? 'select' : 'input');
    input.name = name;
    if (choices) for (const [value, caption] of choices) input.add(new Option(caption, value));
    else { input.type = type; if (type === 'search') input.maxLength = 180; }
    wrap.append(input);
    form.append(wrap);
    return input;
  }
  const overview=node('div');
  const advanced=node('details');
  advanced.append(node('summary','Advanced Data Diagnostics'),
    node('p','Historical dates filter timing evidence and CSV. Current readiness uses active requirement versions.'),form,status,content);
  panel.append(node('h3','Production Data Readiness'),overview,advanced);
  const readinessLabels={ready:'Ready',partial:'Partially ready',not_ready:'Not ready'};
  const issueLabels={tasks:'Tasks not assigned',rates:'Missing approved rates',conversion:'Missing conversions',
    quantity:'Incomplete quantities',timing:'Missing historical timing',mapping:'Unresolved associations',quality:'History needs review'};
  let managementLoad=0;
  async function management() {
    const token=++managementLoad;
    const state=node('p','Loading current forecast readiness…');state.setAttribute('role','status');
    overview.replaceChildren(state);
    try {
      const response=await fetch('/admin/production-requirements/readiness-summary',{cache:'no-store'});
      const data=await response.json();
      if(!response.ok)throw Error(data.message||'Current readiness unavailable.');
      if(token!==managementLoad)return;
      const products=data.products;
      const metrics=node('dl',null,'readiness-metrics');
      for(const [label,count] of [['Manufacturing products',products.length],...Object.entries(readinessLabels)
        .map(([key,label])=>[label,products.filter(row=>row.status===key).length])]) {
        const box=node('div');box.append(node('dt',label),node('dd',String(count)));metrics.append(box);
      }
      const controls=node('div',null,'readiness-filters'),result=node('div');
      const search=node('input');search.type='search';search.setAttribute('aria-label','Search readiness products');
      const readiness=node('select');readiness.setAttribute('aria-label','Forecast readiness');
      const issue=node('select');issue.setAttribute('aria-label','Information needing attention');
      for(const [select,options] of [[readiness,readinessLabels],[issue,issueLabels]]) {
        select.add(new Option('All',''));
        for(const [key,label] of Object.entries(options)) {
          const count=products.filter(row=>select===issue?row.issues.some(([value])=>value===key):row.status===key).length;
          select.add(new Option(label+' ('+count+' products)',key));
        }
      }
      for(const [label,input] of [['Search products',search],['Forecast readiness',readiness],['Information needing attention',issue]]) {
        const wrap=node('label',label);wrap.append(input);controls.append(wrap);
      }
      function draw() {
        result.replaceChildren();
        const term=search.value.trim().toLowerCase();
        const shown=products.filter(row=>[row.name,row.brand].some(value=>String(value||'').toLowerCase().includes(term))&&
          (!readiness.value||row.status===readiness.value)&&(!issue.value||row.issues.some(([key])=>key===issue.value)));
        if(!shown.length)result.append(node('p','No products match these readiness filters.'));
        for(const row of shown) {
          const product=disclosure([row.name,row.brand,readinessLabels[row.status],row.sufficientlyConfigured+' of '+row.required+' required tasks with usable forecasts'].filter(Boolean).join(' · '),details=>{
            if(row.details.length)details.append(list(row.details));
            for(const task of row.tasks) {
              details.append(node('p',task.name+' · '+(task.ready?'Forecast labor available':'Forecast labor requires review')+
                (task.timing==null?' · No exact historical timing':'')+(task.rateProvenance?' · '+(task.rateProvenance.label||task.rateProvenance.source.replaceAll('_',' ')):'')+(task.pendingReplacement?' · Replacement pending':'')));
              if(task.issues.length)details.append(list(task.issues));
              details.append(action('Review '+task.name,()=>showAdminTab('productionRequirements',{itemId:row.id,taskId:task.taskId})));
            }
            details.append(action('Production Requirements',()=>showAdminTab('productionRequirements',{itemId:row.id})),
              action('Catalog & Task Rates',()=>showAdminTab('itemTasks')),action('Labor Review',()=>showAdminTab('review')));
          });
          if(row.issues.length) {
            const summary=product.querySelector('summary');
            summary.append(node('span',' · '+row.issues.map(([,label])=>label).join(' · ')));
          }
          result.append(product);
        }
      }
      search.oninput=readiness.onchange=issue.onchange=draw;
      overview.replaceChildren(metrics,node('p','Issue categories overlap. A product may appear in several issue counts.'),controls,result);
      draw();
    } catch(error) { if(token===managementLoad)state.textContent=error.message; }
  }
  advanced.addEventListener('toggle',()=>{if(advanced.open&&!loaded)load();});
  field('Search requirements', 'q', 'search');
  field('Product', 'product', 'search');
  const brand = field('Brand', 'brand', null, [['', 'All brands']]);
  field('Manufacturing task', 'task', 'search');
  const phases = ['Cooking','Processing','Packaging','Other or Unclassified'];
  field('Phase', 'phase', null, [['', 'All phases'], ...phases.map(phase => [phase,phase])]);
  field('Review filter', 'issue', null, [['','All conditions'], ['missing','Missing exact historical rates'],
    ['mapping','Unresolved mappings'], ['basis','Unconfirmed quantity bases'], ['alternative','Alternative rates available'], ['quality','Data quality concerns']]);
  field('Product type', 'scope', null, [
    ['all','All products'], ['Manufacturing','Manufacturing'], ['Unresolved calendar product','Unresolved calendar products'],
    ['Nonproduction','Nonproduction'], ['Unclassified item','Unclassified items']
  ]);
  field('History from', 'from', 'date');
  field('History through', 'to', 'date');
  const controls = node('div', null, 'readiness-controls'), apply = node('button', 'Apply Filters');
  form.append(controls);
  controls.append(apply, action('Clear Filters', () => { form.reset(); load(1); }), exportLink);
  form.onsubmit = event => { event.preventDefault(); load(1); };

  function rates(req) {
    const sources = [['Exact item/task', req.exact],
      ...req.family.map(source => ['Family · ' + source.name, source]), ['Task-wide', req.taskWide]];
    return table(['Source','Usable / total','Seconds','Quantity','Sec / recorded unit','Recorded units / hour','Valid dates','Included products and warnings'],
      sources.map(([label, source]) => [
        label, source ? format(source.valid) + ' / ' + format(source.records) : 'Unavailable', format(source?.seconds), format(source?.quantity),
        format(source?.secondsPerUnit), format(source?.unitsPerHour),
        [source?.first, source?.last].filter(Boolean).join(' to ') || 'Unavailable',
        [source?.products.join(', '), source?.configuredProducts && 'Configured pool: ' + source.configuredProducts.join(', '),
          ...(source?.warnings || [])].filter(Boolean).join(' · ')
      ]));
  }

  function renderTask(row, product) {
    return disclosure(row.name + (row.id == null ? ' · ID unresolved' : ' · #' + row.id), details => {
      details.append(node('p', row.statuses.join(' · ')),
        node('p', 'Sources · ' + row.sources.join(', ') + '. ' + row.classification + '.'),
        node('p', 'Required task quantity basis · ' + row.taskBasis + ' | Historical timing quantity basis · ' + row.historicalBasis),
        node('p', format(row.exact.ended) + ' ended of ' + format(row.exact.records) + ' exact records. ' +
          format(row.exact.valid) + ' with positive duration and quantity.'),
        rates(row));
      if (row.mapping.length || row.warnings.length) details.append(list([...row.mapping, ...row.warnings]));
      if (row.references.length) details.append(table(['Imported reference','Seconds per recorded unit','Entries','Recorded seconds','Recorded quantity','Source file','Imported on'],
        row.references.map(ref => [ref.task_name, format(ref.average_seconds_per_unit), format(ref.entries),
          format(ref.total_duration_seconds), format(ref.total_quantity), ref.source_file_name || 'Unavailable', ref.imported_at || 'Unavailable'])));
      if (row.action) details.append(node('p', 'Next review · ' + row.action));
      if (product.id && product.batchBasis === 'Unconfirmed') details.append(action('Open Requirement Configuration',
        () => showAdminTab('productionRequirements', { itemId: product.id, taskId: row.id })));
    });
  }

  function renderProduct(product) {
    return disclosure(product.name + (product.id == null ? ' · Item ID unresolved' : ' · #' + product.id), details => {
      if (product.alternateNames.length) details.append(node('p', 'Alternate names · ' + product.alternateNames.join(', ')));
      if (product.calendarNames.length) details.append(node('p', 'Calendar labels · ' + product.calendarNames.join(', ')));
      if (product.batchSource) details.append(node('p', 'Default batch quantity source · ' + product.batchSource));
      if (product.id && product.batchBasis === 'Unconfirmed') {
        const profile = product.profile;
        details.append(node('p', profile ? profile.forecastStatus + ' · ' + profile.status + ' v' + profile.version +
          ' · Confirmed requirements ' + format(profile.confirmedCount) + ' · Approved rates ' + format(profile.approved) +
          ' · Unresolved bases ' + format(profile.missingBases) + ' · Missing conversions ' + format(profile.missingConversions) +
          ' · Borrowed rates ' + format(profile.borrowed||0) + ' · Approved remote replacements ' + format(profile.replacements||0) + ' · Pending average reviews ' + format(profile.pendingAverageReviews||0) + ' · Missing rates ' + format(profile.missingRates) + ' · Pending reviews ' + format(profile.pendingReview) +
          ' · Outstanding diagnostic reviews ' + format(profile.pendingQuality) +
          (profile.draft && profile.draft.version !== profile.version ? ' · Draft v' + profile.draft.version : '') : 'No production profile.'));
        details.append(action('Open Production Requirements', () => showAdminTab('productionRequirements', { itemId: product.id })));
      }
      if (product.candidates.length) details.append(node('p', 'Candidate item IDs · ' + product.candidates.map(item => item.name + ' #' + item.id).join(', ')));
      if (product.families.length) details.append(node('p', 'Configured rate pools · ' + product.families.join(', ')));
      if (product.warnings.length) details.append(list(product.warnings));
      if (product.counts.batches) details.append(node('p', format(product.counts.batches) + ' saved calendar batches'));
      if (product.actual) details.append(node('p', 'Production Tracking · ' + format(product.actual.active_ms / 3600000) +
        ' finalized person-hours across the selected start-date cohort, ' + format(product.actual.sessions) + ' sessions, ' +
        format(product.actual.open) + ' open, ' + format(product.actual.pending) + ' pending, ' + format(product.actual.unlinked) + ' unlinked. This is production-level evidence.'));
      if (product.output.bases.length || product.output.targetBases.length) {
        details.append(table(['Output evidence','Basis','Active events','Batches','Latest update'],
          [...product.output.bases, ...product.output.targetBases].map(row => [
            row.kind === 'plan' ? 'Previously confirmed batch target basis' : row.kind,
            row.basis, format(row.events), format(row.batches), row.latest
          ])), node('p', 'Output evidence does not establish historical timing or task quantity basis.'));
      }
      if (!product.requirements.length) details.append(node('p', 'No task evidence for these filters.'));
      for (const phase of phases) {
        const rows = product.requirements.filter(row => row.phase === phase);
        if (!rows.length) continue;
        details.append(node('h4', phase), ...rows.map(row => renderTask(row,product)));
      }
    });
  }

  function render(data, params) {
    const metrics = node('dl', null, 'readiness-metrics');
    for (const [label, value] of Object.entries(data.summary)) {
      const box = node('div');
      box.append(node('dt', label), node('dd', format(value)));
      metrics.append(box);
    }
    content.append(node('h4', 'Manufacturing coverage'), node('p', 'Coverage totals reflect the historical date range. Other filters apply to the worklist, inventory, and export.'), metrics);
    const { integrity } = data;
    content.append(disclosure('Data source integrity', details => {
      const calendar = integrity.calendarIssues;
      details.append(list([
        format(integrity.orphanRecords) + ' timer records with missing or unmatched item/task relationships',
        format(integrity.missingItem) + ' missing item IDs and ' + format(integrity.missingTask) + ' missing task IDs',
        format(integrity.orphanAssignments) + ' assignments with missing item or task IDs',
        format(calendar.unsupportedRows) + ' unsupported calendar rows and ' + format(calendar.unresolvedGeneratedTasks) + ' unresolved generated tasks',
        format(calendar.duplicateBatchIds) + ' repeated batch IDs and ' + format(calendar.duplicateTaskIds) + ' repeated task IDs'
      ]));
      if (integrity.orphanIDs.length) details.append(table(['Item ID','Task ID','Timer records','Unmatched ID'], integrity.orphanIDs.map(row =>
        [format(row.item), format(row.task), format(row.records), [row.orphanItem && 'Item', row.orphanTask && 'Task'].filter(Boolean).join(' and ')])));
      details.append(action('Open Entries for Review', () => showAdminTab('review')), action('Open Entries', () => showAdminTab('entries')));
    }));
    if (data.worklist.length) content.append(disclosure('Prioritized review worklist', details => {
      details.append(table(['Product','Task','Next review'], data.worklist.map(row => [row.product, row.task || '', row.action])));
    }));
    const pages = Math.max(1, Math.ceil(data.selected / data.pageSize)), pager = node('nav', null, 'readiness-controls');
    const previous = action('Previous products', () => load(page - 1, params));
    const next = action('Next products', () => load(page + 1, params));
    previous.disabled = page <= 1;
    next.disabled = page >= pages;
    pager.append(previous, node('span', 'Page ' + page + ' of ' + pages), next);
    content.append(node('h4', 'Product inventory'), node('p', format(data.selected) + ' matching products'));
    if (!data.products.length) {
      content.append(node('p', 'No products match these filters.'));
      return;
    }
    content.append(table(['Product','Type / brand','Default batch quantity','Task candidates','Exact timing','Missing exact','Alternatives','Mapping conflicts','Historical quantity basis','Production profile'],
      data.products.map(product => {
        const tasks = product.requirements.filter(row => row.requirement);
        const covered = tasks.filter(row => row.exact.secondsPerUnit != null).length;
        return [renderProduct(product), [product.kind, product.brand].filter(Boolean).join(' · '), format(product.batchSize),
          format(tasks.length), format(covered), format(tasks.length - covered), format(tasks.filter(row => row.alternative).length),
          [product.productMapping && 'Product mapping', tasks.some(row => row.mapping.length) && 'Task mapping'].filter(Boolean).join(' · ') || 'None among displayed candidates',
          product.batchBasis === 'Unconfirmed' ? 'Unconfirmed · ' + (product.incomplete ? 'Requirements unresolved' : 'Approval pending') : 'Outside manufacturing readiness',
          product.profile ? 'v' + product.profile.version + ' · ' + product.profile.forecastStatus : 'No profile'];
      })));
    content.append(pager);
  }

  async function load(requestedPage = 1, appliedParams) {
    const params = new URLSearchParams(appliedParams || new FormData(form));
    params.set('page', requestedPage);
    activeRequest?.abort();
    const controller = new AbortController();
    activeRequest = controller;
    content.replaceChildren();
    exportLink.hidden = true;
    status.textContent = 'Loading production data…';
    try {
      const response = await fetch(path + '?' + params, { cache: 'no-store', signal: controller.signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Production data could not be loaded.');
      if (controller.signal.aborted) return;
      const selectedBrand = brand.value;
      brand.replaceChildren(new Option('All brands', ''), ...data.brands.map(name => new Option(name,name)));
      brand.value = selectedBrand;
      page = requestedPage;
      render(data, params);
      params.delete('page');
      exportLink.href = path + '.csv?' + params;
      exportLink.hidden = false;
      status.textContent = '';
      loaded = true;
    } catch (error) {
      if (controller.signal.aborted) return;
      status.textContent = error instanceof SyntaxError ? 'The server did not return diagnostic data.' : error.message;
    }
  }
  return { open: management, load: () => { advanced.open=true;return load(); },
    forProduct: name => {
      const old = panel.querySelector('[data-return-forecast]');
      if (old) old.remove();
      const navigation = node('div');
      navigation.dataset.returnForecast = '';
      globalThis.ProductionCardForecasts?.returnControl(navigation);
      panel.prepend(navigation);
      management();
      advanced.open=true;
      form.reset();
      form.elements.product.value = name;
      return load();
    } };
})();
