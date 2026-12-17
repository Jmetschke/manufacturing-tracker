const ProductionTracking = (() => {
  const panel = document.getElementById('productionTracking');
  if (!panel) return { refresh() {} };
  panel.innerHTML = `
    <h2>Production Tracking</h2>
    <label>Employee <select data-employee><option value="">Choose employee</option></select></label>
    <section class="production-current" aria-label="Current production activity">
      <strong data-current aria-live="polite">Choose an employee</strong>
      <p data-session-detail hidden></p>
      <div data-clock hidden>
        <span>Elapsed active time</span>
        <output aria-label="Active production duration" data-duration aria-live="off">00:00:00</output>
      </div>
      <div class="production-labor-actions">
        <button type="button" data-action="pause">Pause</button>
        <button type="button" data-action="resume">Resume</button>
        <button type="button" data-action="finish">Finish</button>
        <button type="button" data-checklist>View Production Checklist</button>
        <button type="button" data-detailed-tool data-il-hidden>Optional Detailed Task Timer</button>
      </div>
    </section>
    <label><span data-target-label>Scheduled batch or product</span>
      <select data-target><option value="">Choose a batch or product</option></select>
    </label>
    <p class="production-identity-hint">Older batches without a permanent ID are available in the calendar and checklist.</p>
    <label>Production phase (optional) <select data-phase><option value="">Unclassified / Other</option>
      <option value="cooking">Cooking</option><option value="processing">Processing</option>
      <option value="packaging">Packaging</option></select></label>
    <div class="production-labor-actions">
      <button type="button" data-action="start">Start Production</button>
      <button type="button" data-action="switch">Switch Production Item</button>
      <button type="button" data-action="phase">Change Phase</button>
      <button type="button" data-refresh>Refresh session</button>
    </div>
    <p class="production-session-feedback" role="status" data-feedback></p>
  `;
  const get = selector => panel.querySelector(selector);
  const employee = get('[data-employee]'), target = get('[data-target]'), feedback = get('[data-feedback]');
  const phase = get('[data-phase]');
  const actions = [...panel.querySelectorAll('[data-action]')];
  const selectedKey = 'productionTracker.employeeId';
  const pendingKey = 'productionTracker.pendingTransition';
  let session = null, known = false, busy = false, sequence = 0, offset = 0;
  let unavailable = false, finishedEmployee = null;
  function readStorage(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function store(key, value) {
    try {
      if (value == null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {}
  }
  function pendingRequest() {
    try { return JSON.parse(readStorage(pendingKey) || 'null'); } catch { return null; }
  }
  async function send(url, body) {
    const response = await fetch(url, body ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    } : { cache: 'no-store' });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw Object.assign(new Error(data?.message || 'Could not reach Production Tracking.'), { status: response.status });
    return data;
  }
  function formatDuration(ms) {
    const seconds = Math.floor(ms / 1000);
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
  }
  function tick() {
    const time = session?.status === 'running'
      ? session.active_ms + Math.max(0, Date.now() + offset - Date.parse(session.updated_at))
      : session?.active_ms || 0;
    get('[data-duration]').textContent = formatDuration(time);
  }
  const indicator = document.querySelector('[data-active-production]');
  function updateIndicator() {
    if (!indicator) return;
    const current = known && session && String(session.employee_id) === employee.value;
    indicator.hidden = !current || document.getElementById('trackerTab').classList.contains('active');
    indicator.textContent = current ? (session.status === 'paused' ? 'Paused' : 'Running') + ' · ' + session.item_name : '';
    if (current) indicator.title = session.employee_name + ' · Return to Production Tracking';
    else indicator.removeAttribute('title');
  }
  function render() {
    const batch = session?.batch_snapshot ? JSON.parse(session.batch_snapshot) : null;
    const status = session?.status === 'paused' ? 'Paused' : 'Running';
    const name = session?.employee_name || employee.selectedOptions[0]?.textContent;
    get('[data-current]').textContent = !known ? (unavailable ? 'Session unavailable' : employee.value ? 'Checking session…' : 'Choose an employee')
      : session ? status + ' · ' + session.item_name
        : finishedEmployee === employee.value ? 'Production activity finished' : 'Ready to start';
    const detail = get('[data-session-detail]');
    detail.hidden = !known || !session;
    detail.textContent = session ? [
      name, batch?.number && 'Batch ' + batch.number, batch?.date, batch?.units && batch.units + ' units',
      !batch && 'Product without a batch', session.phase && 'Phase: ' + session.phase,
      session.review_status === 'pending' && 'Review pending'
    ].filter(Boolean).join(' · ') : '';
    get('[data-clock]').hidden = !known || !session;
    get('[data-checklist]').hidden = !session?.batch_id;
    get('[data-checklist]').disabled = busy || !known;
    get('[data-detailed-tool]').hidden = !session;
    get('[data-detailed-tool]').disabled = busy || !known;
    get('[data-target-label]').textContent = session ? 'Next batch or product' : 'Scheduled batch or product';
    for (const button of actions) {
      const action = button.dataset.action;
      button.hidden = session ? action === 'start' || action === 'pause' && session.status !== 'running' ||
        action === 'resume' && session.status !== 'paused' : action !== 'start';
      button.disabled = busy || !known || (['start', 'switch'].includes(action) && !target.value) || (action === 'phase' && (phase.value || null) === (session?.phase || null));
    }
    employee.disabled = target.disabled = busy;
    phase.disabled = busy || !known;
    get('[data-refresh]').disabled = busy;
    updateIndicator();
    tick();
  }
  function accept(data) {
    session = data.session;
    phase.value = session?.phase === 'other' ? '' : session?.phase || '';
    known = true;
    offset = Date.parse(data.now) - Date.now();
    render();
  }
  async function recover() {
    const version = ++sequence;
    known = false;
    unavailable = false;
    session = null;
    render();
    checklist?.refresh();
    if (!employee.value) return;
    try {
      const data = await send('/production-labor/active/' + employee.value);
      if (version === sequence) {
        accept(data);
        checklist?.refresh();
      }
    } catch (error) {
      if (version === sequence) {
        unavailable = true;
        feedback.textContent = error.message;
        render();
      }
    }
  }
  function fillOptions(data) {
    const employeeId = employee.value || readStorage(selectedKey);
    const targetValue = target.value;
    employee.replaceChildren(new Option('Choose employee', ''), ...data.employees.map(row => new Option(row.name, row.id)));
    employee.value = employeeId || '';
    target.replaceChildren(new Option('Choose a batch or product', ''));
    if (data.batches.length) {
      const batches = document.createElement('optgroup');
      batches.label = 'Scheduled and outstanding batches';
      for (const row of data.batches) {
        const label = [row.label, row.date, `${row.company.toUpperCase()} batch ${row.number}`, row.units && `${row.units} units`,
          row.metrc && `METRC ${row.metrc}`, row.status].filter(Boolean).join(' · ');
        const option = new Option(label, row.id);
        option.dataset.item = row.item_id;
        option.dataset.batch = row.id;
        batches.append(option);
      }
      target.append(batches);
    }
    const items = document.createElement('optgroup');
    items.label = 'Product without a batch';
    for (const row of data.products) {
      const option = new Option(row.name, 'item:' + row.id);
      option.dataset.item = row.id;
      items.append(option);
    }
    target.append(items);
    target.value = targetValue;
  }
  async function refresh() {
    if (panel.hidden || busy) return;
    const version = ++sequence;
    known = false;
    unavailable = false;
    render();
    try {
      const data = await send('/production-labor/options');
      if (version !== sequence) return;
      fillOptions(data);
      await recover();
    } catch (error) {
      if (version === sequence) {
        if (!known) unavailable = true;
        feedback.textContent = error.message;
        render();
      }
    }
  }
  async function transition(action) {
    if (busy || !known) return;
    const option = target.selectedOptions[0];
    const body = { action, employee_id: Number(employee.value), session_id: session?.id, revision: session?.revision };
    if (action === 'start' || action === 'switch') {
      body.item_id = Number(option?.dataset.item);
      body.batch_id = option?.dataset.batch || null;
    }
    if (['start', 'switch', 'phase'].includes(action)) body.phase = phase.value || null;
    const previous = pendingRequest();
    const key = JSON.stringify(body);
    body.request_id = previous?.key === key ? previous.id : crypto.randomUUID();
    store(pendingKey, JSON.stringify({ key, id: body.request_id }));
    busy = true;
    sequence++;
    feedback.textContent = 'Saving activity…';
    render();
    try {
      const result = await send('/production-labor/transition', body);
      finishedEmployee = action === 'finish' ? employee.value : null;
      if (action === 'start' || action === 'switch') target.value = '';
      accept(result);
      checklist?.refresh();
      store(pendingKey, null);
      feedback.textContent = 'Activity saved.';
    } catch (error) {
      if (error.status >= 400 && error.status < 500) store(pendingKey, null);
      feedback.textContent = error.message;
      await recover();
    } finally {
      busy = false;
      render();
    }
  }
  employee.addEventListener('change', () => {
    store(selectedKey, employee.value);
    feedback.textContent = '';
    finishedEmployee = null;
    recover();
  });
  target.addEventListener('change', render);
  phase.addEventListener('change', render);
  actions.forEach(button => button.addEventListener('click', () => transition(button.dataset.action)));
  get('[data-refresh]').addEventListener('click', refresh);
  window.addEventListener('online', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  window.setInterval(tick, 1000);
  window.ScheduledProductionWork?.attach(panel,employee,target);
  const checklist = window.ProductionProgress?.employee(panel, employee, target, () =>
    session ? session.batch_id : target.selectedOptions[0]?.dataset.batch);
  get('[data-checklist]').addEventListener('click', () => checklist?.open());
  get('[data-detailed-tool]').addEventListener('click', () => {
    if (known && session && String(session.employee_id) === employee.value) {
      window.openDetailedTimerForProduction(session.employee_name);
    }
  });
  render();
  refresh();
  return { refresh, updateIndicator, departureStatus: () => session ? "active" : known ? "inactive" : "unknown" };
})();
