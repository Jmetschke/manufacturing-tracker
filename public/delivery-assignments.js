const DeliveryAssignments = (() => {
  const panel = document.getElementById('deliveryAssignmentsPanel');
  panel.innerHTML = `
    <h2>Delivery Assignments</h2>
    <div class="delivery-assignment-toolbar"><button type="button" data-add-delivery>Add Delivery</button></div>
    <div class="delivery-assignment-grid"></div>
  `;
  const grid = panel.querySelector('.delivery-assignment-grid');
  let nextNumber = 1;
  const weekdays = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' });

  function addCard(assignment = {}) {
    const number = nextNumber++;
    const card = document.createElement('form');
    card.className = 'delivery-assignment-card';
    card.addEventListener('submit', event => event.preventDefault());
    card.setAttribute('aria-labelledby', 'delivery-assignment-' + number);
    card.innerHTML = `
      <div class="delivery-assignment-date">
        <label>Date <input type="date" name="date"></label>
        <div>Day <output aria-label="Delivery day"></output></div>
      </div>
      <header class="delivery-assignment-header">
        <h3 id="delivery-assignment-${number}">Delivery ${number}</h3>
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
    grid.append(card);
    return date;
  }

  panel.querySelector('[data-add-delivery]').addEventListener('click', () => addCard().focus());
  addCard();
  return { addCard };
})();
