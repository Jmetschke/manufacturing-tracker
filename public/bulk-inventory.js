const BulkInventory = (() => {
  const panel = document.getElementById('bulkInventoryPanel');
  const preference = 'bulkInventoryView';
  const readMode = () => {
    try {
      const mode = localStorage.getItem(preference);
      return ['search', 'audit'].includes(mode) ? mode : 'location';
    }
    catch { return 'location'; }
  };
  const state = { mode: readMode(), expanded: '', criteria: {}, scroll: { location: 0, search: 0, audit: 0 } };
  const selected = new Map();
  const audit = { scope: 'location', groups: { location: '', definition: '' }, drafts: new Map(), saving: new Set() };
  let catalog = { locations: [], definitions: [] };
  let rows = [], generation = 0, timer, mounted = false, drag, loadScroll = false;
  let content, controls, navigation, toolbar, status, dialog, renderedQuery, controlsNeedRefresh = false;
  const make = (tag, label, className) => {
    const node = document.createElement(tag);
    if (label != null) node.textContent = label;
    if (className) node.className = className;
    return node;
  };
  function button(label, click) {
    const node = make('button', label);
    node.type = 'button';
    node.addEventListener('click', click);
    return node;
  }
  async function request(path, body) {
    const response = await fetch('/bulk-inventory' + path, body === undefined
      ? { cache: 'no-store' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.message || `Bulk inventory request failed (${response.status}).`);
    if (data == null) throw new Error('The server returned an unreadable inventory response.');
    return data;
  }
  function locationName(location) {
    const duplicate = catalog.locations.some(other => other.id !== location.id &&
      other.name.toLowerCase() === location.name.toLowerCase());
    return duplicate ? `${location.name} (#${location.id})` : location.name;
  }
  const locationChoices = () => catalog.locations.map(location => [location.id, locationName(location)]);
  const definitionChoices = current => catalog.definitions.filter(d => !d.archived || d.id === current).map(d => [d.id, d.name]);
  const instanceLocation = item => locationName({ id: item.location_id, name: item.location_name });
  function field(label, value = '', type = 'text', choices) {
    const wrapper = make('label', label);
    const input = make(choices ? 'select' : type === 'textarea' ? 'textarea' : 'input');
    input.setAttribute('aria-label', label);
    if (choices) choices.forEach(([id, name]) => input.add(new Option(name, id)));
    else if (type !== 'textarea') input.type = type;
    if (type === 'checkbox') input.checked = Boolean(value);
    else input.value = value ?? '';
    if (type === 'number') input.step = 'any';
    if (type === 'textarea') input.maxLength = 4000;
    wrapper.append(input);
    return { wrapper, input };
  }
  function mount() {
    if (mounted) return;
    mounted = true;
    navigation = make('div', null, 'bulk-navigation');
    toolbar = make('div', null, 'bulk-toolbar');
    controls = make('div', null, 'bulk-controls');
    content = make('div');
    status = make('p');
    status.setAttribute('role', 'status');
    dialog = make('dialog', null, 'bulk-dialog');
    panel.append(make('h2', 'Bulk Inventory Locations'), navigation, toolbar, controls, status, content, dialog);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && panel.classList.contains('active') && !dialog.open && state.mode !== 'audit') refresh();
    });
    window.setInterval(() => {
      if (!document.hidden && panel.classList.contains('active') && !dialog.open && !drag && state.mode !== 'audit') refresh();
    }, 15000);
  }
  function navigationControls() {
    navigation.replaceChildren(...[['location', 'Location View'], ['search', 'Inventory Search'], ['audit', 'Audit']].map(([mode, label]) => {
      const control = button(label, () => switchMode(mode));
      control.setAttribute('aria-pressed', String(state.mode === mode));
      return control;
    }));
    if (state.mode === 'location' && state.returnToSearch) navigation.append(button('Back to Search Results', () => {
      state.returnToSearch = false;
      state.highlight = null;
      switchMode('search');
    }));
  }
  function switchMode(mode, after) {
    if (state.mode !== mode) {
      state.scroll[state.mode] = window.scrollY;
      state.mode = mode;
      try { localStorage.setItem(preference, mode); } catch {}
    }
    const requestedMode = state.mode;
    content.replaceChildren();
    selected.clear();
    navigationControls();
    renderControls();
    return refresh(false).then(() => {
      if (state.mode !== requestedMode) return;
      window.scrollTo(0, state.scroll[mode]);
      after?.();
    });
  }
  function picker(value = state.criteria.definition, onPick, { all = true, includeArchived = false } = {}) {
    const wrapper = make('div', null, 'bulk-picker');
    const chosen = catalog.definitions.find(d => String(d.id) === value);
    const placeholder = all ? 'All Items' : 'Choose a Bulk Item';
    const trigger = button(chosen?.name || placeholder, () => {
      choices.hidden = !choices.hidden;
      trigger.setAttribute('aria-expanded', String(!choices.hidden));
      if (!choices.hidden) {
        options();
        search.input.focus();
      }
    });
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-label', 'Inventory item: ' + (chosen?.name || placeholder));
    const choices = make('div');
    choices.hidden = true;
    const search = field('Find an item definition', '', 'search');
    const list = make('div', null, 'bulk-picker-list');
    function options() {
      list.replaceChildren();
      const term = search.input.value.trim().toLowerCase();
      for (const [id, name] of [...(all ? [['', placeholder]] : []), ...
        (includeArchived ? catalog.definitions.map(d => [d.id, d.name]) : definitionChoices(chosen?.id))]) {
        if (id && !name.toLowerCase().includes(term)) continue;
        list.append(button(name, () => {
          if (onPick) return onPick(String(id));
          state.criteria.definition = String(id);
          renderControls();
          controls.querySelector('.bulk-picker button').focus();
          refresh();
        }));
      }
    }
    search.input.addEventListener('input', options);
    choices.addEventListener('keydown', event => {
      if (event.key === 'Escape') { trigger.click(); trigger.focus(); }
    });
    options();
    choices.append(search.wrapper, list);
    wrapper.append(trigger, choices);
    return wrapper;
  }
  function renderControls() {
    controlsNeedRefresh = false;
    controls.replaceChildren();
    if (state.mode === 'audit') return renderAuditControls();
    toolbar.replaceChildren(
      button('Add Location', () => editLocation()),
      button('Add Inventory', () => editInventory()),
      button('Manage Locations', () => choose('Manage Locations', 'Location', locationChoices(),
        id => editLocation(catalog.locations.find(location => location.id === id)), () => editLocation())),
      button('Bulk Item Catalog', () => manageDefinitions()),
      button('Refresh', () => refresh(true))
    );
    updateSelection();
    if (state.mode === 'location') {
      controls.append(button('Reset Location View', () => {
        Object.assign(state, { expanded: '', highlight: null, returnToSearch: false });
        navigationControls();
        renderControls();
        render();
        panel.scrollIntoView();
      }));
      return;
    }
    const advanced = make('details');
    advanced.open = Boolean(state.advanced);
    advanced.addEventListener('toggle', () => { state.advanced = advanced.open; });
    advanced.append(make('summary', 'Filters and sorting'));
    const filter = (key, label, parent, type, choices) => {
      const control = field(label, state.criteria[key] || '', type, choices);
      if (type === 'search') control.input.maxLength = 200;
      control.input.addEventListener(choices || type === 'date' ? 'change' : 'input', () => {
        state.criteria[key] = control.input.value;
        clearTimeout(timer);
        generation += 1;
        timer = setTimeout(() => refresh(), choices || type === 'date' ? 0 : 250);
      });
      parent.append(control.wrapper);
      return control.input;
    };
    filter('keyword', 'Keyword', controls, 'search');
    controls.append(picker(), button('Clear Search', () => {
      state.criteria = {};
      state.advanced = false;
      state.returnToSearch = false;
      switchMode('location');
    }));
    filter('location', 'Location', advanced, 'text', [['', 'All Locations'], ...locationChoices()]);
    filter('category', 'Item category', advanced, 'search');
    filter('lot', 'Lot number', advanced, 'search');
    filter('expiration', 'Expires on or before', advanced, 'date');
    filter('archived', 'Record status', advanced, 'text', [['', 'Active'], ['archived', 'Archived'], ['all', 'Active and archived']]);
    filter('sort', 'Sort by', advanced, 'text', [['', 'Location name'], ['item', 'Item name'], ['expiration', 'Expiration date'], ['quantity', 'Quantity'], ['received', 'Date received'], ['updated', 'Most recently updated']]);
    controls.append(advanced);
  }
  async function refresh(rebuild = false) {
    clearTimeout(timer);
    const version = ++generation;
    const group = audit.groups[audit.scope];
    const filters = state.mode === 'search' ? state.criteria : state.mode === 'audit' && group ? { [audit.scope]: group } : {};
    const params = new URLSearchParams(filters);
    const queryKey = state.mode + ':' + params;
    const pageY = window.scrollY;
    try {
      const [nextCatalog, nextRows] = await Promise.all([request('/catalog'), state.mode === 'audit' && !group ? [] : request('/instances?' + params)]);
      if (version !== generation) return;
      const changed = JSON.stringify(nextCatalog) !== JSON.stringify(catalog);
      const recordsChanged = JSON.stringify(nextRows) !== JSON.stringify(rows);
      catalog = nextCatalog;
      rows = nextRows;
      controlsNeedRefresh ||= changed;
      if (rebuild || (controlsNeedRefresh && !controls.contains(document.activeElement))) renderControls();
      if (rebuild || changed || recordsChanged || queryKey !== renderedQuery || !content.hasChildNodes()) {
        renderedQuery = queryKey;
        selected.forEach((ref, key) => {
          if (!rows.some(item => item.id === key && item.revision === ref.revision && !item.archived)) selected.delete(key);
        });
        render();
        updateSelection();
        if (panel.classList.contains('active')) window.scrollTo(0, pageY);
      }
      status.textContent = '';
    } catch (error) {
      if (version === generation) status.textContent = error.message;
    }
  }
  function renderAuditControls() {
    toolbar.replaceChildren(button('Refresh Audit', () => refresh(true)), button('Recent Audits', showAuditHistory));
    const scope = field('Audit by', audit.scope, 'text', [['location', 'Room / Location'], ['definition', 'Bulk Item']]);
    scope.input.addEventListener('change', () => {
      audit.scope = scope.input.value;
      selectAuditGroup(audit.groups[audit.scope]);
      controls.querySelector('select')?.focus();
    });
    controls.append(scope.wrapper);
    if (audit.scope === 'location') {
      const group = field('Room / Location', audit.groups.location, 'text', [['', 'Choose a location'], ...locationChoices()]);
      group.input.addEventListener('change', () => {
        selectAuditGroup(group.input.value);
        controls.querySelectorAll('select')[1]?.focus();
      });
      controls.append(group.wrapper);
    } else {
      controls.append(picker(audit.groups.definition, id => {
        selectAuditGroup(id);
        controls.querySelector('.bulk-picker button').focus();
      }, { all: false, includeArchived: true }));
    }
  }

  function selectAuditGroup(id) {
    audit.groups[audit.scope] = id;
    content.replaceChildren();
    renderControls();
    refresh();
  }

  function renderAudit() {
    const scope = audit.scope;
    const group = audit.groups[scope];
    if (!group) {
      content.append(make('p', 'Choose a room, location, or bulk item to start an audit.'));
      return;
    }
    if (!rows.length) {
      content.append(make('p', 'There are no active inventory instances in this group.'));
      return;
    }
    const key = scope + ':' + group;
    const draft = audit.drafts.get(key) || new Map();
    audit.drafts.set(key, draft);
    const form = make('form', null, 'bulk-audit-form');
    const intro = make('p', `Review all ${rows.length} instances. Leave a finding blank to mark that instance correct.`);
    form.append(intro);
    const instances = rows;
    for (const item of instances) {
      const card = auditCard(item, instanceLocation(item));
      const finding = field('Finding (optional)', draft.get(item.id), 'textarea');
      finding.input.setAttribute('aria-label', `Finding for ${item.item_name} at ${instanceLocation(item)}, instance ${item.id}`);
      finding.input.readOnly = audit.saving.has(key);
      finding.input.addEventListener('input', () => draft.set(item.id, finding.input.value));
      card.append(finding.wrapper);
      form.append(card);
    }
    const save = make('button', 'Save Audit');
    save.type = 'submit';
    save.disabled = audit.saving.has(key);
    const feedback = make('p');
    feedback.setAttribute('role', 'status');
    form.append(save, feedback);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (audit.saving.has(key)) return;
      audit.saving.add(key);
      save.disabled = true;
      const inputs = form.querySelectorAll('textarea');
      inputs.forEach(input => { input.readOnly = true; });
      let saved;
      try {
        const entries = instances.map(item => ({ ...reference(item), finding: draft.get(item.id) || '' }));
        saved = await request('/audits', { scope, scope_id: Number(group), entries });
        audit.drafts.delete(key);
      } catch (error) {
        if (form.isConnected) feedback.textContent = error.message;
        else status.textContent = error.message;
      } finally {
        audit.saving.delete(key);
        save.disabled = false;
        inputs.forEach(input => { input.readOnly = false; });
      }
      const sameGroup = state.mode === 'audit' && audit.scope === scope && audit.groups[scope] === group &&
        renderedQuery === 'audit:' + new URLSearchParams({ [scope]: group });
      if (sameGroup && (saved || !form.isConnected)) render();
      if (saved && sameGroup && panel.classList.contains('active')) showSavedAudit(saved.id);
    });
    content.append(form);
  }

  function auditCard(item, location) {
    const card = make('article', null, 'bulk-instance');
    const header = make('div', null, 'bulk-audit-heading');
    header.append(make('h4', item.item_name), make('p', location));
    card.append(header, inventoryFacts(item));
    if (item.supplier) card.append(make('p', `Supplier · ${item.supplier}`));
    if (item.received) card.append(make('p', `Date Received · ${item.received}`));
    return card;
  }

  async function showAuditHistory() {
    openDialog('Recent Audits');
    const list = make('div', 'Loading saved audits…');
    dialog.append(list);
    try {
      const audits = await request('/audits');
      list.replaceChildren();
      if (!audits.length) list.append(make('p', 'No audits have been saved.'));
      for (const audit of audits) {
        const label = `${audit.scope_name} · ${new Date(audit.saved_at).toLocaleString()} · ${audit.finding_count} ${audit.finding_count === 1 ? 'finding' : 'findings'}`;
        list.append(button(label, () => showSavedAudit(audit.id)));
      }
    } catch (error) { list.textContent = error.message; }
  }

  async function showSavedAudit(id) {
    openDialog('Saved Audit');
    const report = make('div', 'Loading saved audit…');
    dialog.append(report);
    try {
      const audit = await request('/audits/' + id);
      report.replaceChildren(make('h4', audit.scope_name),
        make('p', `${audit.scope === 'location' ? 'Room / Location' : 'Bulk Item'} · ${new Date(audit.saved_at).toLocaleString()}`),
        make('p', `${audit.instance_count - audit.finding_count} correct · ${audit.finding_count} with findings`));
      for (const item of audit.findings) {
        const card = auditCard(item, item.location_name);
        card.append(make('p', item.finding || 'Correct', 'bulk-notes'));
        report.append(card);
      }
    } catch (error) { report.textContent = error.message; }
  }

  function updateSelection() {
    toolbar.querySelector('[data-bulk-selection]')?.remove();
    if (!selected.size) return;
    const move = button(`Move selected (${selected.size})`, () => moveInventory([...selected.values()]));
    move.dataset.bulkSelection = '';
    toolbar.append(move);
  }
  const formatQuantity = number => number.toLocaleString(undefined, { maximumFractionDigits: 12 });
  function totals(items, showName = true) {
    const sums = new Map();
    for (const item of items) {
      if (item.quantity == null) continue;
      const unit = item.unit.trim();
      const key = JSON.stringify([item.definition_id, unit.toLowerCase()]);
      const total = sums.get(key) || { name: item.item_name, unit, amount: 0 };
      total.amount += item.quantity;
      sums.set(key, total);
    }
    return [...sums.values()].map(t => `${showName ? t.name + ' · ' : ''}${formatQuantity(t.amount)}${t.unit ? ' ' + t.unit : ''}`);
  }
  function render() {
    content.replaceChildren();
    if (state.mode === 'audit') return renderAudit();
    const grouped = new Map();
    for (const item of rows) {
      if (!grouped.has(item.location_id)) grouped.set(item.location_id, []);
      grouped.get(item.location_id).push(item);
    }
    if (state.mode === 'search') renderSearch(grouped);
    else renderLocations(grouped);
  }
  function renderSearch(grouped) {
    const definition = catalog.definitions.find(d => String(d.id) === state.criteria.definition);
    const label = [definition?.name, state.criteria.keyword?.trim()].filter(Boolean).join(' · ') || 'All inventory';
    const summary = make('section', null, 'bulk-summary');
    summary.append(make('h3', label), make('p', `${rows.length} inventory instances · ${grouped.size} locations`));
    appendTotals(summary, rows, !definition);
    content.append(summary);
    if (!rows.length) content.append(make('p', 'No matching inventory was found.'));
    for (const [locationId, items] of grouped) {
      const group = make('section', null, 'bulk-group');
      group.append(make('h3', instanceLocation(items[0])),
        make('p', `${items.length} inventory instances`),
        button('Go to Location', () => goToLocation(locationId)));
      appendTotals(group, items, !definition);
      group.append(...items.map(inventoryCard));
      content.append(group);
    }
  }
  function appendTotals(parent, items, showName) {
    if (!items.length) return;
    const list = make('ul', null, 'bulk-totals');
    totals(items, showName).forEach(total => list.append(make('li', total)));
    if (!list.childElementCount) return;
    parent.append(list);
  }
  function renderLocations(grouped) {
    const grid = make('div', null, 'bulk-grid');
    const locations = catalog.locations;
    if (!locations.length) content.append(make('p', 'No locations yet. Add a location to get started.'));
    for (const location of locations) {
      const items = grouped.get(location.id) || [];
      const card = make('article', null, 'bulk-location');
      card.dataset.bulkLocation = location.id;
      if (state.highlight?.location === location.id) card.classList.add('bulk-highlight');
      card.append(make('h3', locationName(location)),
        make('p', `${items.length} inventory instances`));
      const preview = make('ul');
      items.slice(0, 3).forEach(item => preview.append(make('li', `${item.item_name}${item.quantity == null ? '' : ' · ' + formatQuantity(item.quantity)}`)));
      const actions=make('div',null,'bulk-location-actions');
      actions.append(button('View All', () => { state.expanded = location.id; render(); focusExpanded(); }),button('Add Inventory',()=>addInventory(location.id)));
      card.append(preview,actions);
      grid.append(card);
    }
    content.append(grid);
    const expanded = locations.find(l => l.id === state.expanded);
    if (!expanded) return;
    const section = make('section', null, 'bulk-group');
    section.dataset.bulkExpanded = '';
    const items = grouped.get(expanded.id) || [];
    const focused = state.highlight?.item;
    section.append(make('h3', locationName(expanded)),
      button('Close inventory list', () => { state.expanded = ''; state.highlight = null; render(); }),
      button('Add Inventory Here', () => editInventory({ location_id: expanded.id })),
      button('Edit Location', () => editLocation(expanded)));
    if (!items.length) section.append(make('p', 'No active inventory at this location.'));
    if (focused && !items.some(item => item.id === focused)) section.append(make('p', 'The selected record is archived or has moved.'));
    section.append(...items.map(inventoryCard));
    // Keep location drop targets within reach when an inventory list is open.
    content.insertBefore(section, grid);
  }
  function focusExpanded() {
    content.querySelector('[data-bulk-expanded]')?.scrollIntoView({ block: 'start' });
  }
  function goToLocation(location, item) {
    Object.assign(state, { expanded: location, highlight: { location, item }, returnToSearch: state.mode === 'search' || state.returnToSearch });
    switchMode('location', () => {
      content.querySelector(`[data-bulk-location="${location}"]`)?.scrollIntoView({ block: 'nearest' });
      const target = item && content.querySelector(`[data-bulk-instance="${item}"]`);
      if (target) target.focus({ preventScroll: true });
      (target || content.querySelector('[data-bulk-expanded]'))?.scrollIntoView({ block: 'nearest' });
    });
  }
  function inventoryFacts(item) {
    const facts = make('div', null, 'bulk-facts');
    if (item.quantity != null) facts.append(make('p', `QTY · ${formatQuantity(item.quantity)}`));
    const fields = [['batch_date', 'Batch Date'], ['lot', 'Lot or Batch Number'], ['expiration', 'Expiration Date']];
    for (const [key, label] of fields) {
      if (item[key]) facts.append(make('p', `${label} · ${item[key]}`));
    }
    if (item.archived) facts.append(make('p', 'Archived'));
    if (item.notes) facts.append(make('p', item.notes, 'bulk-notes'));
    return facts;
  }
  function inventoryCard(item) {
    const card = make('article', null, 'bulk-instance');
    card.dataset.bulkInstance = item.id;
    card.tabIndex = -1;
    if (state.mode === 'location' && item.id === state.highlight?.item) card.classList.add('bulk-highlight');
    card.append(make('h4', item.item_name), inventoryFacts(item));
    if (!item.archived) {
      const pick = field('Select for move', false, 'checkbox');
      pick.input.checked = selected.has(item.id);
      pick.input.setAttribute('aria-label', 'Select ' + item.item_name + ' for move');
      pick.input.addEventListener('change', () => {
        if (pick.input.checked) selected.set(item.id, reference(item));
        else selected.delete(item.id);
        updateSelection();
      });
      card.append(pick.wrapper);
      if (state.mode === 'location') {
        const handle = button('Drag to Location', () => moveInventory([reference(item)]));
        handle.className = 'bulk-drag';
        enableDrag(handle, item);
        card.append(handle);
      }
    }
    const menu = make('details', null, 'bulk-options');
    menu.append(make('summary', 'Options'));
    const action = (name, handler) => menu.append(button(name, () => { menu.open = false; handler(); }));
    action('View Details', () => viewDetails(item));
    if (!item.archived) {
      action('Edit Inventory', () => editInventory(item));
      action('Edit Notes', () => editInstance(item, 'notes', 'Edit Notes', [['notes', 'Notes', 'textarea']]));
      action('Adjust Quantity', () => editInstance(item, 'quantity', 'Adjust Quantity', [['quantity', 'QTY', 'number', null, false]]));
      action('Change Location', () => moveInventory([reference(item)]));
      if (item.quantity != null && item.quantity > 0) action('Split Inventory', () => editInstance({ ...item, quantity: '' }, 'split', 'Split Inventory', [
        ['quantity', 'Quantity to split', 'number'], ['location_id', 'Destination', 'text', locationChoices()]
      ]));
      action('Duplicate Inventory', () => editInstance(item, 'duplicate', 'Duplicate Inventory', [], 'Create a second instance with the same details?'));
      action('Archive Inventory', () => editInstance(item, 'archive', 'Archive Inventory', [], 'Archive this inventory instance?'));
    }
    action('View Movement History', () => viewHistory(item));
    action('Go to Location', () => goToLocation(item.location_id, item.id));
    if (state.mode === 'location') action('Find All Instances', () => {
      state.criteria = { definition: String(item.definition_id) };
      state.scroll.search = 0;
      switchMode('search', () => panel.scrollIntoView());
    });
    card.append(menu);
    return card;
  }
  const reference = item => ({ id: item.id, revision: item.revision });
  function enableDrag(handle, item) {
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary) return;
      handle.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, active: false };
    });
    let target, frame, point, ignoreClick = false;
    const locate = () => {
      const { x, y } = point;
      if (y > window.innerHeight - 65) window.scrollBy(0, 12);
      if (y < 95) window.scrollBy(0, -12);
      target?.classList.remove('bulk-drop-target');
      target = document.elementFromPoint(x, y)?.closest('[data-bulk-location]');
      target?.classList.add('bulk-drop-target');
      frame = requestAnimationFrame(locate);
    };
    handle.addEventListener('pointermove', event => {
      if (drag?.id !== event.pointerId) return;
      point = { x: event.clientX, y: event.clientY };
      if (!drag.active && Math.hypot(point.x - drag.x, point.y - drag.y) > 8) {
        drag.active = true;
        locate();
      }
    });
    function finish(event) {
      if (drag?.id !== event.pointerId) return;
      const active = drag.active;
      drag = null;
      cancelAnimationFrame(frame);
      target?.classList.remove('bulk-drop-target');
      const destination = Number(target?.dataset.bulkLocation);
      target = null;
      if (!active) return;
      ignoreClick = true;
      setTimeout(() => { ignoreClick = false; }, 350);
      if (event.type === 'pointerup' && destination && destination !== item.location_id) {
        saveMove([reference(item)], destination).catch(error => { status.textContent = error.message; });
      }
    }
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
    handle.addEventListener('lostpointercapture', finish);
    handle.addEventListener('click', event => {
      if (ignoreClick) event.stopImmediatePropagation();
    }, true);
  }
  function openDialog(title) {
    dialog.oncancel=null;dialog.replaceChildren(make('h3', title), button('Close', () => dialog.close()));
    if (!dialog.open) dialog.showModal();
  }
  function formDialog(title, specs, values, onSave, description) {
    openDialog(title);
    const form = make('form');
    if (description) form.append(make('p', description));
    const fields = specs.map(([key, label, type, choices, required]) => {
      const control = field(label, values[key], type, choices);
      control.input.required = required ?? Boolean(choices || type === 'number' || key === 'name');
      if (type === 'number' && key === 'quantity') control.input.min = '0';
      if (type === 'text' || !type) control.input.maxLength = 200;
      form.append(control.wrapper);
      return [key, control.input];
    });
    const save = make('button', 'Save');
    save.type = 'submit';
    const feedback = make('p');
    feedback.setAttribute('role', 'status');
    form.append(save, feedback);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      feedback.textContent = 'Saving…';
      const read = input => {
        if (input.type === 'checkbox') return input.checked;
        if (input.type === 'number') return input.value === '' ? null : input.valueAsNumber;
        if (input.tagName === 'SELECT') return Number(input.value);
        return input.value;
      };
      try {
        await onSave(Object.fromEntries(fields.map(([key, input]) => [key, read(input)])));
        if (form.isConnected) dialog.close();
        await refresh(true);
      } catch (error) {
        feedback.textContent = error.message;
        save.disabled = false;
      }
    });
    dialog.append(form);
    fields[0]?.[1].focus();
  }
  function choose(title, label, choices, edit, add) {
    openDialog(title);
    if (choices.length) {
      const control = field(label, choices[0][0], 'text', choices);
      dialog.append(control.wrapper, button('Edit Selected', () => edit(Number(control.input.value))));
    }
    dialog.append(button('Add ' + label, add));
  }
  function editLocation(location = {}) {
    const fields = [['name', 'Location']];
    if (location.id) fields.push(['display_order', 'Display order', 'number']);
    formDialog(location.id ? 'Edit Location' : 'Add Location', fields, location,
      values => request('/location', { ...values, id: location.id }));
  }
  function manageDefinitions() {
    choose('Bulk Item Catalog', 'Bulk Item', catalog.definitions.map(d => [d.id, d.name + (d.archived ? ' (archived)' : '')]),
      id => editDefinition(catalog.definitions.find(d => d.id === id)), () => editDefinition());
  }
  function editDefinition(definition = {}) {
    formDialog(definition.id ? 'Edit Bulk Item' : 'Add Bulk Item', [
      ['name', 'Name'], ['description', 'Description', 'textarea'], ['category', 'Category'],
      ['sku', 'SKU or internal item number'], ['supplier', 'Supplier'], ['archived', 'Archive definition', 'checkbox']
    ], definition, values => request('/definition', { ...values, id: definition.id }));
  }
  function addInventory(locationId=state.expanded) {
    openDialog('Add Inventory');
    if(!catalog.locations.length){dialog.append(button('Add Location',()=>editLocation()));return;}
    const form=make('form',null,'bulk-entry-form');
    const location=field('Storage location',locationId,'text',[['','Select location'],...locationChoices()]);
    location.input.required=true;
    const list=make('datalist');list.id='bulk-inventory-item-names';
    for(const definition of catalog.definitions.filter(row=>!row.archived))list.append(new Option(definition.name));
    const entries=make('div',null,'bulk-entry-list'),feedback=make('p');
    feedback.setAttribute('role','status');
    const actions=make('div',null,'bulk-entry-actions'),save=make('button','Save All Items');
    save.type='submit';
    const add=button('Add Another Item',()=>addRow(true));
    actions.append(add,save,feedback);form.append(location.wrapper,list,entries,actions);dialog.append(form);
    let pending;
    function addRow(focus=false){
      const row=make('section',null,'bulk-entry-row'),name=field('Item name');
      name.input.required=true;name.input.maxLength=200;name.input.setAttribute('list',list.id);
      name.input.placeholder='Search or enter a new item name';
      const hint=make('small');
      function updateHint(){
        const value=name.input.value.trim().toLowerCase();
        const match=catalog.definitions.find(item=>item.name.toLowerCase()===value);
        hint.textContent=value?(match?match.archived?'Archived item · restore before use':'Existing inventory item':'New item will be added to the catalog'):'';
      }
      name.input.oninput=updateHint;
      const remove=button('Remove',()=>{row.remove();if(!entries.children.length)addRow();});
      const optional=make('details');optional.append(make('summary','Batch information and notes'));
      const additional=make('details');additional.append(make('summary','Additional information'));
      const controls=[['batch_date','Batch date','date',optional],['lot','Lot or batch number','text',optional],['notes','Notes','textarea',optional],
        ['quantity','Quantity','number',additional],['expiration','Expiration date','date',additional],['supplier','Supplier','text',additional],['received','Date received','date',additional]].map(([key,label,type,parent])=>{
        const control=field(label,'',type);if(type==='number')control.input.min='0';if(type==='text')control.input.maxLength=200;
        parent.append(control.wrapper);return [key,control.input];
      });
      row.append(name.wrapper,hint,remove,optional,additional);entries.append(row);
      row.read=()=>{
        const itemName=name.input.value.trim();
        if(!itemName)throw Error('Enter an item name for each row.');
        const existing=catalog.definitions.find(item=>item.name.toLowerCase()===itemName.toLowerCase()&&!item.archived);
        return {...(existing?{definition_id:existing.id}:{item_name:itemName}),...Object.fromEntries(controls.map(([key,input])=>[key,input.type==='number'?(input.value===''?null:input.valueAsNumber):input.value]))};
      };
      if(focus)name.input.focus();
    }
    addRow();
    form.onsubmit=async event=>{
      event.preventDefault();if(save.disabled)return;
      let body;try{body={location_id:Number(location.input.value),items:[...entries.children].map(row=>row.read())};}catch(error){feedback.textContent=error.message;return;}
      const fingerprint=JSON.stringify(body);
      if(pending?.fingerprint!==fingerprint)pending={fingerprint,id:crypto.randomUUID()};
      const controls=[...dialog.querySelectorAll('button,input,select,textarea')].map(control=>[control,control.disabled]);
      controls.forEach(([control])=>control.disabled=true);dialog.oncancel=event=>event.preventDefault();feedback.textContent='Saving inventory…';
      try{await request('/instances/bulk',{...body,request_id:pending.id});dialog.close();await refresh(true);}
      catch(error){feedback.textContent=error.message;}
      finally{controls.forEach(([control,disabled])=>control.disabled=disabled);dialog.oncancel=null;}
    };
  }
  function editInventory(item={}) {
    if(!item.id){addInventory(item.location_id??state.expanded);return;}
    const specs=[
      ['definition_id','Bulk item','text',[['','Select item'],...definitionChoices(item.definition_id)]],
      ['location_id','Location','text',[['','Select location'],...locationChoices()]],
      ['batch_date','Batch date','date',null,false],['lot','Lot or batch number'],['notes','Notes','textarea'],
      ['quantity','QTY','number',null,false],['expiration','Expiration date','date'],['supplier','Supplier'],['received','Date received','date']
    ];
    editInstance(item,'edit','Edit Inventory',specs);
  }
  function editInstance(item, action, title, specs, description) {
    formDialog(title, specs, item, values => request(`/instances/${item.id}/${action}`, { ...values, revision: item.revision }), description);
  }
  function moveInventory(instances) {
    formDialog('Change Location', [['location_id', 'Destination', 'text', [['', 'Select location'], ...locationChoices()]]],
      {}, values => saveMove(instances, values.location_id, false));
  }
  async function saveMove(instances, location_id, reload = true) {
    await request('/move', { instances, location_id });
    selected.clear();
    if (reload) await refresh();
  }
  function viewDetails(item) {
    openDialog(item.item_name);
    dialog.append(make('p', instanceLocation(item)), inventoryFacts(item));
    for (const [key, label] of [['supplier', 'Supplier'], ['received', 'Date Received']]) {
      if (item[key]) dialog.append(make('p', `${label} · ${item[key]}`));
    }
  }
  async function viewHistory(item) {
    openDialog('Movement History');
    const list = make('div');
    dialog.append(list);
    try {
      const history = await request('/history/' + item.id);
      if (!history.length) list.append(make('p', 'No movements recorded.'));
      for (const entry of history) {
        list.append(make('p', `${new Date(entry.moved_at).toLocaleString()} · ${entry.action}${entry.quantity == null ? '' : ' · ' + formatQuantity(entry.quantity) + (entry.unit ? ' ' + entry.unit : '')} · ${entry.from_location ? entry.from_location + ' → ' : ''}${entry.to_location}`));
      }
    } catch (error) { list.textContent = error.message; }
  }
  function load() {
    mount();
    navigationControls();
    renderControls();
    status.textContent = 'Loading inventory…';
    refresh(true).then(() => {
      if (loadScroll && panel.classList.contains('active')) window.scrollTo(0, state.scroll[state.mode]);
      loadScroll = false;
    });
  }
  function leave() {
    if (!mounted || !panel.classList.contains('active')) return;
    state.scroll[state.mode] = window.scrollY;
    loadScroll = true;
  }
  return { load, leave };
})();
