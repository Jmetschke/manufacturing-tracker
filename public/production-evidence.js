window.ProductionEvidence = (() => {
  const bases = ['piece', 'retail unit', 'package', 'multipack', 'bag', 'case', 'g', 'kg', 'oz', 'lb', 'batch'];
  const phaseChoices = ['cooking', 'processing', 'packaging', 'other'].map(value => [value, value]);
  const time = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', dateStyle: 'short', timeStyle: 'short' });
  const hours = ms => (ms / 3_600_000).toFixed(2) + ' h';
  const displayTime = value => time.format(new Date(value)) + ' CT';
  function node(tag, value) {
    const result = document.createElement(tag);
    if (value != null) result.textContent = value;
    return result;
  }
  function button(label, action) {
    const result = node('button', label);
    result.type = 'button';
    result.onclick = action;
    return result;
  }
  async function request(url, body) {
    const response = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.message || 'Production evidence is unavailable.');
    return data;
  }
  function field(form, label, name, options = {}) {
    const wrap = node('label', label);
    const input = node(options.choices ? 'select' : 'input');
    input.name = name;
    input.setAttribute('aria-label', label);
    if (options.choices) options.choices.forEach(([value, caption]) => input.add(new Option(caption, value)));
    else input.type = options.type || 'text';
    input.required = Boolean(options.required);
    if (options.type === 'number') { input.step = 'any'; input.min = 0; }
    if (options.value != null) input.value = options.value;
    wrap.append(input);
    form.append(wrap);
    return input;
  }
  function formAction(form, label, action) {
    const submit = node('button', label);
    const feedback = node('p');
    feedback.setAttribute('role', 'status');
    form.append(submit, feedback);
    let pending;
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        const values = Object.fromEntries(new FormData(form));
        const key = JSON.stringify(values);
        if (pending?.key !== key) pending = { key, id: crypto.randomUUID() };
        await action(values, pending.id);
      } catch (error) { feedback.textContent = error.message; }
      finally { submit.disabled = false; }
    };
  }
  function basisField(form, value = '') {
    const known = bases.includes(value);
    const select = field(form, 'Quantity basis', 'basis', { required: true, value: value && !known ? 'custom' : value,
      choices: [['', 'Choose a basis'], ...bases.map(value => [value, value]), ['custom', 'Other (name the unit)']] });
    const custom = field(form, 'Other unit name', 'custom_basis', { value: value && !known ? value.replace(/^other: /, '') : '' });
    function toggle() {
      custom.required = select.value === 'custom';
      custom.parentElement.hidden = !custom.required;
    }
    select.onchange = toggle;
    toggle();
  }
  function basis(values) {
    return values.basis === 'custom' ? 'other: ' + values.custom_basis.trim() : values.basis;
  }
  function appendProgress(card, batch, admin = false) {
    const section = node('details');
    section.className = 'production-evidence';
    section.append(node('summary', 'Production Progress'));
    section.addEventListener('click', event => event.stopPropagation());
    section.addEventListener('keydown', event => event.stopPropagation());
    card.append(section);
    const content = node('div');
    section.append(content);
    if (!batch.batch_id) {
      content.textContent = 'Progress requires a permanent batch ID.';
      return;
    }
    const url = '/production-output/' + batch.batch_id;
    async function refresh(message) {
      content.textContent = 'Loading progress…';
      try {
        const data = await request(url);
        content.replaceChildren();
        if (message) content.append(node('p', message));
        content.append(node('p', `Planned: ${data.planned ?? 'Unavailable'}${data.basis ? ' ' + data.basis : ''}`));
        if (data.remaining != null) content.append(node('p', `Remaining: ${data.remaining} ${data.basis}`));
        if (data.history.length) content.append(node('p', 'Last update: ' + displayTime(data.history[0].recorded_at)));
        for (const warning of data.warnings) content.append(node('p', warning));
        for (const group of data.groups) {
          const scope = data.batch.tasks?.find(task => task.id === group.batch_task_id)?.name || group.phase || (group.batch_task_id ? 'Archived task' : 'Batch output');
          content.append(node('p', `${scope}: ${group.accepted} accepted · ${group.rejected} rejected (${group.basis})`));
        }
        const history = node('details');
        history.append(node('summary', 'Progress History'));
        const replaced = new Set(data.history.map(event => event.supersedes_id));
        for (const event of data.history) {
          const item = node('article');
          const scope = data.batch.tasks?.find(task => task.id === event.batch_task_id)?.name || event.phase || (event.batch_task_id ? event.batch_task_id : 'batch');
          item.append(node('p', `${event.kind} · ${event.quantity} ${event.basis} · ${scope} · ${displayTime(event.effective_at)} · ${event.actor}${replaced.has(event.id) ? ' · Superseded' : ''}`));
          if (event.notes) item.append(node('p', event.notes));
          if (event.reason) item.append(node('p', 'Reason: ' + event.reason));
          if (admin && event.kind !== 'plan' && !replaced.has(event.id)) {
            const edit = button('Correct Output', () => {
              edit.disabled = true;
              item.append(outputForm(data, event));
            });
            item.append(edit);
          }
          history.append(item);
        }
        if (!data.history.length) history.append(node('p', 'No output recorded.'));
        content.append(history);
        if (data.available) {
          const add = node('details');
          add.append(node('summary', 'Record Output'), outputForm(data));
          content.append(add);
          if (admin && data.planned > 0) {
            const plan = node('details'), form = node('form');
            plan.append(node('summary', 'Confirm Planned Basis'), form);
            basisField(form, data.basis || '');
            field(form, 'Confirmation reason', 'reason', { required: true });
            formAction(form, 'Save Planned Basis', async (values, request_id) => {
              await request('/admin' + url, { request_id, kind: 'plan', planned: data.planned,
                previous_plan: data.history.find(event => event.kind === 'plan')?.id || null, basis: basis(values), reason: values.reason });
              await refresh('Planned basis confirmed.');
            });
            content.append(plan);
          }
        }
      } catch (error) { content.textContent = error.message; }
    }
    function outputForm(data, correction) {
      const form = node('form');
      if (!correction) {
        field(form, 'Output result', 'kind', { choices: [['accepted','Accepted'], ['rejected','Rejected']] });
        const options = [['', 'Batch output'], ...phaseChoices.map(([value, label]) => ['phase:' + value,label]),
          ...(data.batch.tasks || []).map(task => ['task:' + task.id, task.name])];
        field(form, 'Output scope', 'scope', { choices: options });
      }
      field(form, 'Quantity', 'quantity', { type: 'number', required: true, value: correction?.quantity });
      basisField(form, correction?.basis || '');
      field(form, 'Notes', 'notes', { value: correction?.notes || '' });
      if (correction) field(form, 'Correction reason', 'reason', { required: true });
      if (!admin) {
        const employee = field(form, 'Recorded by', 'employee_id', { choices: [['', 'Choose employee']], required: true });
        request('/production-labor/roster').then(roster => {
          for (const row of roster) employee.add(new Option(row.name, row.id));
        }).catch(error => { employee.options[0].text = error.message; });
      }
      formAction(form, correction ? 'Save Correction' : 'Save Output', async (values, request_id) => {
        const [scope, value] = (values.scope || '').split(':');
        await request((admin ? '/admin' : '') + url, {
          request_id, kind: values.kind, quantity: Number(values.quantity), basis: basis(values),
          phase: scope === 'phase' ? value : null, batch_task_id: scope === 'task' ? value : null,
          employee_id: values.employee_id, notes: values.notes, reason: values.reason,
          supersedes_id: correction?.id, revision: correction?.revision
        });
        await refresh('Progress saved.');
      });
      return form;
    }
    section.addEventListener('toggle', () => { if (section.open) refresh(); });
  }

  function appendAdmin(panel, reviewHost, filterForm) {
    const box = node('details'), body = node('div');
    box.className = 'production-evidence';
    box.append(node('summary', 'Task Attribution Review'), filterForm, body);
    const outputBox = node('details'), outputBody = node('div');
    outputBox.className = 'production-evidence';
    outputBox.append(node('summary', 'Production Output Review'), outputBody);
    reviewHost.append(box);
    panel.append(outputBox);
    let sequence = 0;
    async function refresh(message) {
      if (!box.open) return;
      const version = ++sequence;
      body.textContent = 'Loading attribution review count and records…';
      try {
        const data = await request('/admin/production-task-links?' + new URLSearchParams(new FormData(filterForm)));
        if (version !== sequence) return;
        body.replaceChildren();
        if (message) body.append(node('p', message));
        body.append(node('p', data.entries.filter(entry => entry.status === 'review').length + ' linked entries need attribution review in these results.'));
        body.append(node('p', 'Attributed task time is part of batch session labor. Quantities stay on their original task logs.'));
        for (const [title, lines] of [
          ['Attributed by task', data.taskTotals.map(([label, amount]) => `${label} · ${hours(amount)}`)],
          ['Attributed by Central workday', data.workdays.map(([label, amount]) => `${label} · ${hours(amount)}`)],
          ['Standalone Task Timer totals for these dates, across the roster', data.standalone.map(row => `${row.task} · ${hours(row.active_ms)} · ${row.entries} entries`)]
        ]) {
          const group = node('details');
          group.append(node('summary', title));
          group.append(...(lines.length ? lines : ['No recorded hours.']).map(line => node('p', line)));
          body.append(group);
        }
        if (!data.entries.length) body.append(node('p', 'No linked detailed timers matched these filters.'));
        for (const entry of data.entries) {
          const card = node('article');
          card.className = 'production-session';
          card.append(node('h4', `${entry.employee} · ${entry.task_name || 'Unassigned task'} · #${entry.log_id}`),
            node('p', `${entry.status} · ${hours((entry.duration_seconds || 0) * 1000)} recorded · Quantity ${entry.quantity ?? 'not submitted'}`));
          if (entry.crossed) card.append(node('p', 'This timer crosses production sessions. Review the proposed time intervals. Quantity remains on the original detailed record.'));
          if (entry.overlaps?.length) card.append(node('p', 'Overlapping detailed records: ' + entry.overlaps.join(', ')));
          if (entry.paused_detail) card.append(node('p', 'This detailed timer has pauses without exact recorded intervals. Keep it excluded or review the original log.'));
          for (const allocation of entry.allocations) {
            card.append(node('p', `${allocation.item} · ${hours(allocation.active_ms)} · ${allocation.batch_task_id || allocation.batch_id || 'Product only'}`));
          }
          if (entry.reviews.length) {
            const history = node('details');
            history.append(node('summary', 'Attribution History'));
            for (const row of entry.reviews) history.append(node('p', `${row.decision} · ${displayTime(row.recorded_at)} · ${row.reason}`));
            card.append(history);
          }
          if (entry.snapshot) {
            const form = node('form');
            form.hidden = true;
            const review = button('Review Attribution', () => { form.hidden = false; review.hidden = true; });
            field(form, 'Attribution decision', 'decision', { choices: [['exclude', 'Exclude from attributed detail'], ['confirm', 'Confirm selected time intervals']] });
            for (const candidate of entry.candidates) {
              const group = node('fieldset');
              group.append(node('legend', `${candidate.item} · ${hours(candidate.active_ms)} · ${candidate.batch_id || 'Unlinked production'}`));
              const check = node('input');
              check.type = 'checkbox';
              check.name = 'session:' + candidate.id;
              check.disabled = candidate.item_id !== entry.item_id;
              const label = node('label', 'Use this interval ');
              label.append(check);
              group.append(label);
              for (const [start, end] of candidate.intervals) group.append(node('p', `${displayTime(start)} → ${displayTime(end)}`));
              if (candidate.task_options?.length) field(group, 'Batch task', 'task:' + candidate.id, {
                choices: [['', 'Leave at batch level'], ...candidate.task_options.map(task => [task.id, task.name])]
              });
              form.append(group);
            }
            field(form, 'Review reason', 'reason', { required: true });
            formAction(form, 'Save Attribution Review', async (values, request_id) => {
              const sessions = entry.candidates.filter(candidate => values['session:' + candidate.id])
                .map(candidate => ({ id: candidate.id, task: values['task:' + candidate.id] || null }));
              await request('/admin/production-task-links/' + entry.log_id + '/review', {
                request_id, decision: values.decision, reason: values.reason, snapshot: entry.snapshot,
                previous_review: entry.reviews[0]?.id || null, sessions
              });
              await refresh('Attribution decision saved. The detailed time log is unchanged.');
            });
            card.append(review, form);
          }
          body.append(card);
        }
      } catch (error) { if (version === sequence) body.textContent = "Attribution count unavailable. " + error.message; }
    }
    filterForm.addEventListener('submit', event => { event.preventDefault(); refresh(); });
    box.addEventListener('toggle', () => { if (box.open) refresh(); });
    outputBox.addEventListener('toggle', async () => {
      if (!outputBox.open) return;
      outputBody.textContent = 'Loading batches with recorded output…';
      try {
        const rows = await request('/admin/production-output');
        outputBody.replaceChildren();
        if (!rows.length) outputBody.append(node('p', 'No production output recorded.'));
        for (const row of rows) {
          const card = node('section');
          card.append(node('h4', `${row.label} · ${row.date} · Batch ${row.number}`));
          appendProgress(card, { batch_id: row.id }, true);
          outputBody.append(card);
        }
      } catch (error) { outputBody.textContent = error.message; }
    });
    return {
      isOpen: () => box.open,
      open() {
        if (box.open) return refresh();
        box.open = true;
        box.querySelector('summary').focus();
      }
    };
  }

  const employee = document.getElementById('employee');
  const taskLink = document.getElementById('linkTaskToProduction');
  let selected, pendingTask, version = 0;
  async function refreshTask() {
    if (!employee || !taskLink) return;
    const attempt = ++version;
    const name = employee.value;
    selected = null;
    taskLink.checked = false;
    taskLink.parentElement.hidden = true;
    if (!name) return;
    try {
      const roster = await request('/production-labor/roster');
      const matches = roster.filter(row => row.name === name);
      if (matches.length !== 1) return;
      const { session } = await request('/production-labor/active/' + matches[0].id);
      if (attempt !== version || !session) return;
      selected = { name, id: session.id };
      taskLink.parentElement.hidden = false;
      taskLink.parentElement.lastChild.textContent = ` Link this task to ${session.item_name} production`;
    } catch {}
  }
  employee?.addEventListener('change', refreshTask);
  window.addEventListener('production-task-mode', refreshTask);
  function taskSession(name) {
    if (!taskLink?.checked || selected?.name !== name) return undefined;
    const key = JSON.stringify([selected.id, document.getElementById('item').value, document.getElementById('task').value,
      document.getElementById('work_date').value, document.getElementById('dispensary_name').value]);
    if (pendingTask?.key !== key) pendingTask = { key, id: crypto.randomUUID() };
    return { production_session_id: selected.id, production_request_id: pendingTask.id };
  }
  function taskStarted() { pendingTask = null; }
  return { appendProgress, appendAdmin, taskSession, taskStarted };
})();
