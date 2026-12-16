const ProductionTracking = (() => {
  const panel = document.getElementById('productionTracking');
  const detail = document.getElementById('detailedTaskTimer');
  if (!panel || !detail) return { showMode() {}, refresh() {} };
  panel.innerHTML = `
    <label>Employee <select data-employee><option value="">Choose employee</option></select></label>
    <div class="production-current" aria-live="polite">
      <strong data-current>Choose an employee to recover their session.</strong>
      <output aria-label="Active production duration" data-duration>00:00:00</output>
    </div>
    <label>Batch or product <select data-target><option value="">Choose a batch or product</option></select></label>
    <p class="production-identity-hint">For older batches without a permanent ID, use the calendar or checklist. Batch-linked timing is unavailable.</p>
    <label>Production phase (optional) <select data-phase><option value="">Unclassified / Other</option>
      <option value="cooking">Cooking</option><option value="processing">Processing</option>
      <option value="packaging">Packaging</option></select></label>
    <div class="production-labor-actions">
      <button type="button" data-action="start">Start Production</button>
      <button type="button" data-action="pause">Pause</button>
      <button type="button" data-action="resume">Resume</button>
      <button type="button" data-action="finish">Finish</button>
      <button type="button" data-action="phase">Change Phase</button>
      <button type="button" data-action="switch">Switch Production</button>
      <button type="button" data-refresh>Refresh session</button>
    </div>
    <p role="status" data-feedback></p>
  `;
  const get = selector => panel.querySelector(selector);
  const employee = get('[data-employee]'), target = get('[data-target]'), feedback = get('[data-feedback]');
  const phase = get('[data-phase]');
  const actions = [...panel.querySelectorAll('[data-action]')];
  const modeButtons = [...document.querySelectorAll('[data-timer-mode]')];
  const selectedKey = 'productionTracker.employeeId';
  const pendingKey = 'productionTracker.pendingTransition';
  let session = null, known = false, busy = false, sequence = 0, offset = 0;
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
  function render() {
    const batch = session?.batch_snapshot ? JSON.parse(session.batch_snapshot) : null;
    get('[data-current]').textContent = !known ? (employee.value ? 'Checking the employee’s current session.' : 'Choose an employee to recover their session.')
      : session ? [session.item_name, batch ? `${batch.date} · Batch ${batch.number}` : 'Unlinked', session.phase || 'Unclassified', session.status].join(' · ')
        : 'No active production session';
    for (const button of actions) {
      const action = button.dataset.action;
      button.hidden = session ? action === 'start' || action === 'pause' && session.status !== 'running' ||
        action === 'resume' && session.status !== 'paused' : action !== 'start';
      button.disabled = busy || !known || (['start', 'switch'].includes(action) && !target.value) || (action === 'phase' && (phase.value || null) === (session?.phase || null));
    }
    employee.disabled = target.disabled = phase.disabled = busy;
    get('[data-refresh]').disabled = busy;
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
    session = null;
    render();
    if (!employee.value) return;
    try {
      const data = await send('/production-labor/active/' + employee.value);
      if (version === sequence) accept(data);
    } catch (error) {
      if (version === sequence) feedback.textContent = error.message;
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
    try {
      const data = await send('/production-labor/options');
      if (version !== sequence) return;
      fillOptions(data);
      await recover();
    } catch (error) { if (version === sequence) feedback.textContent = error.message; }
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
      accept(await send('/production-labor/transition', body));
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
  function showMode(mode) {
    panel.hidden = mode !== 'production';
    detail.hidden = mode !== 'task';
    modeButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.timerMode === mode)));
    if (mode === 'production') refresh();
    else window.dispatchEvent(new Event('production-task-mode'));
  }
  modeButtons.forEach(button => button.addEventListener('click', () => showMode(button.dataset.timerMode)));
  employee.addEventListener('change', () => {
    store(selectedKey, employee.value);
    feedback.textContent = '';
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
  window.ProductionProgress?.employee(panel,employee,target);
  render();
  refresh();
  return { showMode, refresh, departureStatus: () => session ? "active" : known ? "inactive" : "unknown" };
})();
