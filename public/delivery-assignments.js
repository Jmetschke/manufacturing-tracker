const DeliveryAssignments = (() => {
  const panel = document.getElementById('deliveryAssignmentsPanel');
  panel.innerHTML = `
    <h2>Delivery Assignments</h2>
    <div class="delivery-assignment-toolbar">
      <form data-import-delivery>
        <label>Delivery schedule (.xlsx) <input type="file" accept=".xlsx" required></label>
        <button type="submit">Import Schedule</button>
      </form>
      <button type="button" data-add-delivery>Add Delivery</button>
    </div>
    <p data-delivery-status role="status"></p>
    <div class="delivery-assignment-grid"></div>
  `;
  const grid = panel.querySelector('.delivery-assignment-grid');
  const status = panel.querySelector('[data-delivery-status]');
  const navigation = document.createElement('nav');
  navigation.className = 'delivery-day-navigation';
  navigation.setAttribute('aria-label', 'Delivery days');
  navigation.hidden = true;
  navigation.innerHTML = '<button type="button">Previous day</button><small>Swipe left or right to change days</small><button type="button">Next day</button>';
  grid.before(navigation);
  const [previous, next] = navigation.querySelectorAll('button');
  let schedule = { today: '', tomorrow: '', assignments: [] };
  let activeDay = '';
  let requestVersion = 0;
  let loaded = false;
  let importing = false;
  let desktopDay = '';
  const phone = matchMedia('(max-width: 760px)');
  const desktopDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
  const weekdays = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' });
  const centralDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit'
  });

  function dateValue(value) {
    return new Date(value + 'T00:00:00Z');
  }

  function addCard(container, assignment, number) {
    const card = document.createElement('form');
    card.className = 'delivery-assignment-card';

    card.setAttribute('aria-labelledby', `delivery-assignment-${assignment.date}-${number}`);
    card.innerHTML = `
      <div class="delivery-assignment-date">
        <label>Date <input type="date" name="date"></label>
        <div>Day <output aria-label="Delivery day"></output></div>
      </div>
      <header class="delivery-assignment-header">
        <h3 id="delivery-assignment-${assignment.date}-${number}">Delivery ${number}</h3>
        <label><input type="checkbox" name="swag"> Swag?</label>
        <label><input type="checkbox" name="isNew"> New?</label>
      </header>
      <div class="delivery-assignment-route">
        <label>Van <input type="text" name="van"></label>
        <label>Dpt. Time <input type="time" name="departureTime"></label>
        <label class="delivery-assignment-driver">Driver <input type="text" name="driver"></label>
      </div>
      <table>
        <thead><tr><th scope="col">Dispo Name</th><th scope="col">Delivery Time</th></tr></thead>
        <tbody></tbody>
      </table>
      <div class="delivery-card-actions"><button type="submit">Save Delivery</button><small role="status"></small></div>
    `;

    for (const input of card.querySelectorAll('[name]')) {
      if (input.type === 'checkbox') input.checked = assignment[input.name] === true;
      else input.value = assignment[input.name] ?? '';
    }
    const date = card.querySelector('[name="date"]');
    const day = card.querySelector('output');
    function updateDay() {
      day.textContent = date.value ? weekdays.format(new Date(date.value + 'T00:00:00Z')) : '—';
    }
    date.addEventListener('input', updateDay);
    updateDay();

    const rows = card.querySelector('tbody');
    const stops = assignment.stops ?? [];
    for (let index = 0; index < Math.max(4, stops.length); index++) {
      const row = rows.insertRow();
      const name = document.createElement('input');
      name.type = 'text';
      name.setAttribute('aria-label', 'Dispo name for stop ' + (index + 1));
      name.value = stops[index]?.name ?? '';
      const time = document.createElement('input');
      time.type = 'time';
      time.setAttribute('aria-label', 'Delivery time for stop ' + (index + 1));
      time.value = stops[index]?.time ?? '';
      row.insertCell().append(name);
      row.insertCell().append(time);
    }
    const save = card.querySelector('[type="submit"]');
    const feedback = card.querySelector('[role="status"]');
    card.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      try {
        const values = Object.fromEntries([...card.querySelectorAll('[name]')].map(input =>
          [input.name, input.type === 'checkbox' ? input.checked : input.value]));
        values.stops = [...rows.rows].map(row => {
          const [name, time] = row.querySelectorAll('input');
          return { name: name.value, time: time.value };
        });
        const saved = await send('/delivery-assignments/card', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...values, id: assignment.id, revision: assignment.revision })
        });
        const originalDate = assignment.date;
        Object.assign(assignment, saved);
        if (saved.date !== originalDate) {
          activeDay = desktopDay = saved.date;
          render();
        } else feedback.textContent = 'Saved.';
      } catch (error) { feedback.textContent = error.message; }
      finally { save.disabled = false; }
    });
    card.querySelector('[name="driver"]').required = true;
    date.required = true;
    container.append(card);
    return date;
  }

  function days() {
    return [...new Set([schedule.today, ...schedule.assignments.map(card => card.date)])].filter(Boolean).sort();
  }

  function offsetDay(date, step) {
    const nextDate = dateValue(date);
    nextDate.setUTCDate(nextDate.getUTCDate() + step);
    return nextDate.toISOString().slice(0, 10);
  }

  function updateNavigation() {
    const dates = days();
    if (!dates.length) return;
    navigation.hidden = phone.matches && dates.length < 2;
    if (phone.matches) {
      const index = dates.indexOf(activeDay);
      previous.disabled = index <= 0;
      next.disabled = index >= dates.length - 1;
    } else {
      previous.disabled = desktopDay <= dates[0];
      next.disabled = desktopDay >= dates.at(-1);
      ensureDay(desktopDay);
      ensureDay(offsetDay(desktopDay, 1));
    }
    const visible = phone.matches ? [activeDay] : [desktopDay, offsetDay(desktopDay, 1)];
    for (const section of grid.children) section.hidden = !visible.includes(section.dataset.deliveryDate);
  }

  function moveDay(step) {
    const dates = days();
    if (phone.matches) {
      const nextDate = dates[dates.indexOf(activeDay) + step];
      if (!nextDate) return;
      activeDay = nextDate;
      updateNavigation();
      navigation.scrollIntoView({ block: 'nearest' });
    } else {
      const nextDate = offsetDay(desktopDay, step);
      if (nextDate < dates[0] || nextDate > dates.at(-1)) return;
      desktopDay = nextDate;
      updateNavigation();
    }
  }
  phone.addEventListener('change', updateNavigation);
  previous.addEventListener('click', () => moveDay(-1));
  next.addEventListener('click', () => moveDay(1));
  let gesture;
  grid.addEventListener('touchstart', event => {
    gesture = undefined;
    if (event.touches.length !== 1 || event.target.closest('input, button, label')) return;
    const { clientX, clientY } = event.touches[0];
    gesture = { clientX, clientY };
  }, { passive: true });
  grid.addEventListener('touchcancel', () => { gesture = undefined; }, { passive: true });
  grid.addEventListener('touchend', event => {
    if (!gesture || !phone.matches) return;
    const dx = event.changedTouches[0].clientX - gesture.clientX;
    const dy = event.changedTouches[0].clientY - gesture.clientY;
    gesture = undefined;
    if (Math.abs(dx) >= 45 && Math.abs(dx) > 1.5 * Math.abs(dy)) moveDay(dx < 0 ? 1 : -1);
  }, { passive: true });

  function ensureDay(date) {
    const sections = [...grid.children];
    const existing = sections.find(section => section.dataset.deliveryDate === date);
    if (existing) return existing;

    const section = document.createElement('section');
    section.dataset.deliveryDate = date;
    section.className = 'delivery-assignment-day';
    const label = date === schedule.today ? 'Today' : date === schedule.tomorrow ? 'Tomorrow' : weekdays.format(dateValue(date));
    const heading = document.createElement('h3');
    heading.textContent = `${label} · ${desktopDate.format(dateValue(date))}`;
    section.append(heading);
    const cards = schedule.assignments.filter(card => card.date === date);
    cards.forEach((card, index) => addCard(section, card, index + 1));
    if (!cards.length) {
      const empty = document.createElement('p');
      empty.textContent = 'No deliveries scheduled.';
      section.append(empty);
    }
    const following = sections.find(day => day.dataset.deliveryDate > date);
    grid.insertBefore(section, following ?? null);
    return section;
  }

  function render() {
    grid.replaceChildren();
    const dates = days();
    if (!dates.includes(activeDay)) activeDay = schedule.today;
    if (!desktopDay || desktopDay < dates[0] || desktopDay > dates.at(-1)) desktopDay = schedule.today;
    dates.forEach(ensureDay);
    updateNavigation();
  }

  async function send(url, options = {}) {
    const response = await fetch(url, { cache: 'no-store', ...options });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.message || 'Could not access the delivery schedule.');
    return result;
  }

  async function load() {
    if (importing) return;
    const version = ++requestVersion;
    try {
      const result = await send('/delivery-assignments');
      if (version !== requestVersion) return;
      const changedDay = schedule.today !== result.today;
      if (changedDay) activeDay = desktopDay = result.today;
      if (JSON.stringify(schedule) !== JSON.stringify(result)) {
        schedule = result;
        render();
      }
      loaded = true;
      if (status.dataset.loadError) {
        status.textContent = '';
        delete status.dataset.loadError;
      }
    } catch (error) {
      if (version === requestVersion) {
        status.dataset.loadError = 'true';
        status.textContent = error.message;
      }
    }
  }

  const importForm = panel.querySelector('[data-import-delivery]');
  const fileInput = importForm.querySelector('input');
  const importButton = importForm.querySelector('button');
  importForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (importing) return;
    const file = fileInput.files[0];
    if (!file || !/\.xlsx$/i.test(file.name)) {
      status.textContent = 'Choose an Excel .xlsx workbook.';
      return;
    }
    importing = true;
    requestVersion++;
    importButton.disabled = true;
    fileInput.disabled = true;
    status.textContent = 'Reading the delivery schedule…';
    try {
      const { importedCount, missingDriver, conflictingDetails, ...result } = await send('/delivery-assignments/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
        body: file
      });
      schedule = result;
      loaded = true;
      activeDay = desktopDay = schedule.today;
      render();
      const messages = [`Saved ${importedCount} delivery ${importedCount === 1 ? 'card' : 'cards'} for today and upcoming dates.`];
      if (missingDriver) messages.push(`Skipped ${missingDriver} ${missingDriver === 1 ? 'stop' : 'stops'} without a driver.`);
      if (conflictingDetails) messages.push('Some vans or departure times differed for the same driver and date. The first values listed were used.');
      delete status.dataset.loadError;
      status.textContent = messages.join(' ');
      fileInput.value = '';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      importing = false;
      importButton.disabled = false;
      fileInput.disabled = false;
    }
  });

  panel.querySelector('[data-add-delivery]').addEventListener('click', () => {
    if (!loaded || importing) return;
    const date = phone.matches ? activeDay : desktopDay;
    const section = [...grid.querySelectorAll('[data-delivery-date]')].find(node => node.dataset.deliveryDate === date);
    if (!section) return;
    section.querySelector(':scope > p')?.remove();
    const draft = { date };
    schedule.assignments.push(draft);
    addCard(section, draft, section.querySelectorAll('form').length + 1).focus();
    updateNavigation();
  });
  function checkDate() {
    if (!panel.classList.contains('active') || document.hidden) return;
    const parts = Object.fromEntries(centralDate.formatToParts(new Date()).map(({ type, value }) => [type, value]));
    if (!loaded || `${parts.year}-${parts.month}-${parts.day}` !== schedule.today) load();
  }
  document.addEventListener('visibilitychange', checkDate);
  window.setInterval(checkDate, 30_000);
  return { load };
})();
