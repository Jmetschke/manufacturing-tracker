const BulkInventory = (() => {
  const panel = document.getElementById('bulkInventoryPanel');
  const preference = 'bulkInventoryView';
  const readMode = () => {
    try { return localStorage.getItem(preference) === 'search' ? 'search' : 'location'; }
    catch { return 'location'; }
  };
  const state = { mode: readMode(), room: '', expanded: '', criteria: {}, scroll: { location: 0, search: 0 } };
  const selected = new Map();
  let catalog = { rooms: [], locations: [], definitions: [] };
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
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || 'Unable to access bulk inventory.');
    return data;
  }
  const roomName = room => catalog.rooms.find(item => item.id === room)?.name || '';
  const locationChoices = () => catalog.locations.map(l => [l.id, `${roomName(l.room_id)} / ${l.name}`]);
  const definitionChoices = current => catalog.definitions.filter(d => !d.archived || d.id === current).map(d => [d.id, d.name]);
  const roomChoices = () => catalog.rooms.map(r => [r.id, r.name]);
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
      if (!document.hidden && panel.classList.contains('active')) refresh();
    });
    window.setInterval(() => {
      if (!document.hidden && panel.classList.contains('active') && !dialog.open && !drag) refresh();
    }, 15000);
  }
  function navigationControls() {
    navigation.replaceChildren(...[['location', 'Location View'], ['search', 'Inventory Search']].map(([mode, label]) => {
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
  function picker() {
    const wrapper = make('div', null, 'bulk-picker');
    const chosen = catalog.definitions.find(d => String(d.id) === state.criteria.definition);
    const trigger = button(chosen?.name || 'All Items', () => {
      choices.hidden = !choices.hidden;
      trigger.setAttribute('aria-expanded', String(!choices.hidden));
      if (!choices.hidden) {
        options();
        search.input.focus();
      }
    });
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-label', 'Inventory item: ' + (chosen?.name || 'All Items'));
    const choices = make('div');
    choices.hidden = true;
    const search = field('Find an item definition', '', 'search');
    const list = make('div', null, 'bulk-picker-list');
    function options() {
      list.replaceChildren();
      const term = search.input.value.trim().toLowerCase();
      for (const [id, name] of [['', 'All Items'], ...definitionChoices(chosen?.id)]) {
        if (id && !name.toLowerCase().includes(term)) continue;
        list.append(button(name, () => {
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
    toolbar.replaceChildren(
      button('Add Location', () => editLocation()),
      button('Add Inventory', () => editInventory()),
      button('Manage Rooms and Locations', () => manageLocations()),
      button('Item Definitions', () => manageDefinitions()),
      button('Refresh', () => refresh(true))
    );
    updateSelection();
    controls.replaceChildren();
    if (state.mode === 'location') {
      const room = field('Room', state.room, 'text', [['', 'All Rooms'], ...roomChoices()]);
      room.input.addEventListener('change', () => {
        state.room = room.input.value;
        state.highlight = null;
        render();
      });
      controls.append(room.wrapper, button('Reset Location View', () => {
        Object.assign(state, { room: '', expanded: '', highlight: null, returnToSearch: false });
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
        if (key === 'room') {
          state.criteria.location = '';
          const location = advanced.querySelector('[data-location-filter]');
          location.replaceChildren(...locationFilter().map(([id, name]) => new Option(name, id)));
        }
        clearTimeout(timer);
        generation += 1;
        timer = setTimeout(() => refresh(), choices || type === 'date' ? 0 : 250);
      });
      parent.append(control.wrapper);
      return control.input;
    };
    const locationFilter = () => [['', 'All Locations'], ...locationChoices().filter(([id]) =>
      !state.criteria.room || catalog.locations.some(l => l.id === id && String(l.room_id) === state.criteria.room))];
    filter('keyword', 'Keyword', controls, 'search');
    controls.append(picker(), button('Clear Search', () => {
      state.criteria = {};
      state.advanced = false;
      state.returnToSearch = false;
      switchMode('location');
    }));
    filter('room', 'Room', advanced, 'text', [['', 'All Rooms'], ...roomChoices()]);
    filter('location', 'Storage location', advanced, 'text', locationFilter()).dataset.locationFilter = '';
    filter('category', 'Item category', advanced, 'search');
    filter('status', 'Inventory status', advanced, 'search');
    filter('lot', 'Lot number', advanced, 'search');
    filter('expiration', 'Expires on or before', advanced, 'date');
    filter('archived', 'Record status', advanced, 'text', [['', 'Active'], ['archived', 'Archived'], ['all', 'Active and archived']]);
    filter('sort', 'Sort by', advanced, 'text', [['', 'Location name'], ['item', 'Item name'], ['expiration', 'Expiration date'], ['quantity', 'Quantity'], ['received', 'Date received'], ['updated', 'Most recently updated']]);
    controls.append(advanced);
  }
  async function refresh(rebuild = false) {
    clearTimeout(timer);
    const version = ++generation;
    const params = new URLSearchParams(state.mode === 'search' ? state.criteria : {});
    const queryKey = state.mode + ':' + params;
    const pageY = window.scrollY;
    try {
      const [nextCatalog, nextRows] = await Promise.all([request('/catalog'), request('/instances?' + params)]);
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
      const unit = item.unit.trim();
      const key = JSON.stringify([item.definition_id, unit.toLowerCase()]);
      const total = sums.get(key) || { name: item.item_name, unit, amount: 0 };
      total.amount += item.quantity;
      sums.set(key, total);
    }
    return [...sums.values()].map(t => `${showName ? t.name + ' · ' : ''}${formatQuantity(t.amount)} ${t.unit}`);
  }
  function render() {
    content.replaceChildren();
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
      const { room_name, location_name, code, room_id } = items[0];
      const group = make('section', null, 'bulk-group');
      group.append(make('h3', `${room_name} / ${location_name}${code ? ' · ' + code : ''}`),
        make('p', `${items.length} inventory instances`),
        button('Go to Location', () => goToLocation(locationId, room_id)));
      appendTotals(group, items, !definition);
      group.append(...items.map(inventoryCard));
      content.append(group);
    }
  }
  function appendTotals(parent, items, showName) {
    if (!items.length) return;
    const list = make('ul', null, 'bulk-totals');
    totals(items, showName).forEach(total => list.append(make('li', total)));
    parent.append(list);
  }
  function renderLocations(grouped) {
    const grid = make('div', null, 'bulk-grid');
    const locations = catalog.locations.filter(l => !state.room || String(l.room_id) === state.room);
    if (!locations.length) content.append(make('p', 'No locations in this view. Add a room and location to get started.'));
    for (const location of locations) {
      const items = grouped.get(location.id) || [];
      const card = make('article', null, 'bulk-location');
      card.dataset.bulkLocation = location.id;
      if (state.highlight?.location === location.id) card.classList.add('bulk-highlight');
      card.append(make('h3', location.name), make('p', [roomName(location.room_id), location.code].filter(Boolean).join(' · ')),
        make('p', `${items.length} inventory instances`));
      const preview = make('ul');
      items.slice(0, 3).forEach(item => preview.append(make('li', `${item.item_name} · ${formatQuantity(item.quantity)} ${item.unit}`)));
      card.append(preview, button('View All', () => { state.expanded = location.id; render(); focusExpanded(); }));
      grid.append(card);
    }
    content.append(grid);
    const expanded = locations.find(l => l.id === state.expanded);
    if (!expanded) return;
    const section = make('section', null, 'bulk-group');
    section.dataset.bulkExpanded = '';
    const items = grouped.get(expanded.id) || [];
    const focused = state.highlight?.item;
    section.append(make('h3', `${roomName(expanded.room_id)} / ${expanded.name}`),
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
  function goToLocation(location, room, item) {
    Object.assign(state, { room: String(room), expanded: location, highlight: { location, item }, returnToSearch: state.mode === 'search' || state.returnToSearch });
    switchMode('location', () => {
      content.querySelector(`[data-bulk-location="${location}"]`)?.scrollIntoView({ block: 'nearest' });
      const target = item && content.querySelector(`[data-bulk-instance="${item}"]`);
      if (target) target.focus({ preventScroll: true });
      (target || content.querySelector('[data-bulk-expanded]'))?.scrollIntoView({ block: 'nearest' });
    });
  }
  function inventoryFacts(item) {
    const facts = make('div', null, 'bulk-facts');
    facts.append(make('p', `${formatQuantity(item.quantity)} ${item.unit}`));
    for (const [key, label] of [['lot', 'Lot'], ['expiration', 'Expiration'], ['container', 'Container'], ['status', 'Status']]) {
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
      action('Adjust Quantity', () => editInstance(item, 'quantity', 'Adjust Quantity', [['quantity', 'Quantity', 'number']]));
      action('Change Location', () => moveInventory([reference(item)]));
      action('Split Inventory', () => editInstance({ ...item, quantity: '', container: '' }, 'split', 'Split Inventory', [
        ['quantity', `Quantity to split (${item.unit})`, 'number'], ['location_id', 'Destination', 'text', locationChoices()], ['container', 'New container identifier']
      ]));
      action('Duplicate Inventory', () => editInstance(item, 'duplicate', 'Duplicate Inventory', [], 'Create a second instance with the same details?'));
      action('Archive Inventory', () => editInstance(item, 'archive', 'Archive Inventory', [], 'Archive this inventory instance?'));
    }
    action('View Movement History', () => viewHistory(item));
    action('Go to Location', () => goToLocation(item.location_id, item.room_id, item.id));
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
    dialog.replaceChildren(make('h3', title), button('Close', () => dialog.close()));
    if (!dialog.open) dialog.showModal();
  }
  function formDialog(title, specs, values, onSave, description) {
    openDialog(title);
    const form = make('form');
    if (description) form.append(make('p', description));
    const fields = specs.map(([key, label, type, choices]) => {
      const control = field(label, values[key], type, choices);
      if (choices || type === 'number' || ['name', 'unit'].includes(key)) control.input.required = true;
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
      save.disabled = true;
      const read = input => {
        if (input.type === 'checkbox') return input.checked;
        if (input.type === 'number') return input.valueAsNumber;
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
  function manageLocations() {
    openDialog('Manage Rooms and Locations');
    dialog.append(
      button('Rooms', () => choose('Rooms', 'Room', roomChoices(),
        id => editRoom(catalog.rooms.find(r => r.id === id)), () => editRoom())),
      button('Locations', () => choose('Locations', 'Location', locationChoices(),
        id => editLocation(catalog.locations.find(l => l.id === id)), () => editLocation()))
    );
  }
  function editRoom(room = {}, after) {
    formDialog(room.id ? 'Edit Room' : 'Add Room', [['name', 'Room name']], room, async values => {
      const result = await request('/room', { ...values, id: room.id });
      if (after) {
        await refresh(true);
        after(result.id);
      }
    });
  }
  function editLocation(location = {}) {
    if (!catalog.rooms.length) return editRoom({}, room_id => editLocation({ room_id }));
    formDialog(location.id ? 'Edit Location' : 'Add Location', [
      ['room_id', 'Room', 'text', roomChoices()], ['name', 'Location name'], ['code', 'Location code'],
      ['display_order', 'Display order', 'number']
    ], { room_id: Number(state.room) || catalog.rooms[0].id, display_order: (catalog.locations.at(-1)?.display_order ?? 0) + 1, ...location },
    values => request('/location', { ...values, id: location.id }));
  }
  function manageDefinitions() {
    choose('Item Definitions', 'Item Definition', catalog.definitions.map(d => [d.id, d.name + (d.archived ? ' (archived)' : '')]),
      id => editDefinition(catalog.definitions.find(d => d.id === id)), () => editDefinition());
  }
  function editDefinition(definition = {}) {
    formDialog(definition.id ? 'Edit Item Definition' : 'Add Item Definition', [
      ['name', 'Name'], ['description', 'Description', 'textarea'], ['category', 'Category'],
      ['sku', 'SKU or internal item number'], ['supplier', 'Supplier'], ['archived', 'Archive definition', 'checkbox']
    ], definition, values => request('/definition', { ...values, id: definition.id }));
  }
  function editInventory(item = {}) {
    if (!catalog.locations.length || !definitionChoices(item.definition_id).length) {
      openDialog('Add Inventory');
      if (!catalog.locations.length) dialog.append(button('Add Location', () => editLocation()));
      if (!definitionChoices(item.definition_id).length) dialog.append(button('Add Item Definition', () => editDefinition()));
      return;
    }
    const specs = [
      ['definition_id', 'Item definition', 'text', [['', 'Select item'], ...definitionChoices(item.definition_id)]],
      ['location_id', 'Location', 'text', [['', 'Select location'], ...locationChoices()]],
      ['quantity', 'Quantity', 'number'], ['unit', 'Unit'], ['lot', 'Lot or batch number'],
      ['expiration', 'Expiration date', 'date'], ['container', 'Container identifier'], ['status', 'Inventory status'],
      ['notes', 'Notes', 'textarea'], ['supplier', 'Supplier'], ['received', 'Date received', 'date']
    ];
    if (item.id) editInstance(item, 'edit', 'Edit Inventory', specs);
    else formDialog('Add Inventory', specs, { location_id: state.expanded, ...item }, values => request('/instances', values));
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
    dialog.append(make('p', `${item.room_name} / ${item.location_name}${item.code ? ' · ' + item.code : ''}`), inventoryFacts(item));
    for (const [key, label] of [['description', 'Description'], ['category', 'Category'], ['sku', 'SKU'], ['supplier', 'Supplier'], ['received', 'Date received']]) {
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
        list.append(make('p', `${new Date(entry.moved_at).toLocaleString()} · ${entry.action} · ${formatQuantity(entry.quantity)} ${entry.unit} · ${entry.from_location ? entry.from_location + ' → ' : ''}${entry.to_location}`));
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
