const StorageLocations = (() => {
  let locations = [];
  let archives = [];
  let stockReceipts = [];
  const categories = ['Ingredients', 'Packaging', 'Equipment', 'Misc'];
  const expanded = new Set();
  async function request(url, body) {
    const response = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.message || 'Unable to save or load storage data');
    }
    return response.json();
  }
  function populate(select) {
    const value = select.value;
    select.replaceChildren(new Option('Select location', ''));
    locations.forEach(location => select.add(new Option(location.name, location.name)));
    select.add(new Option('+ Add location…', '__add_location__'));
    select.value = value === '__add_location__' ? '' : value;
  }
  function bind(select) {
    populate(select);
    select.addEventListener('change', async () => {
      if (select.value !== '__add_location__') return;
      select.value = '';
      const location = await addLocation();
      if (location) select.value = location.name;
    });
  }
  function createSelect() {
    const select = document.createElement('select');
    select.dataset.storageLocation = '';
    select.required = true;
    select.setAttribute('aria-label', 'Storage location');
    bind(select);
    refresh().catch(error => { alert(error.message); });
    return select;
  }
  async function refresh() {
    await request('/storage-stock/reconcile', {});
    const results = await Promise.all([request('/storage-locations'), EquipmentInventory.refresh(), request('/storage-archives'), request('/storage-stock/receipts')]);
    locations = results[0];
    archives = results[2];
    stockReceipts = results[3];
    document.querySelectorAll('[data-storage-location]').forEach(populate);
  }
  async function addLocation() {
    const name = prompt('New location name:');
    if (!name || !name.trim()) return;
    try {
      const location = await request('/storage-locations', { name: name.trim() });
      await refresh();
      render();
      return location;
    } catch (error) { alert(error.message); }
  }
  function element(tag, text) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }
  function destinationSelect(location, label) {
    const select = element('select');
    select.setAttribute('aria-label', label);
    select.add(new Option('Choose destination room', ''));
    locations.filter(other => other.id !== location.id).forEach(other => select.add(new Option(other.name, other.id)));
    return select;
  }
  async function changeStorage(button, url, body, message) {
    button.disabled = true;
    const status = document.getElementById('storageStatus');
    try {
      await request(url, body);
      await refresh();
      render();
      status.textContent = message;
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  }
  function receiptCard(receipt) {
    const card=element('article');card.className='storage-archive-item';
    card.append(element('h4',receipt.item_name),element('p',`Standard item: ${receipt.standard_item_name || 'Unknown'}`),
      element('p',`Original quantity: ${receipt.original_quantity} ${receipt.original_unit}${receipt.original_units_per_package==null?'':` · ${receipt.original_units_per_package} items per package`}`),
      element('p',`Stock added at conversion: ${receipt.credited_quantity} ${receipt.stock_unit}`),
      element('p',`Location at conversion: ${receipt.last_location}`),
      element('p',`${receipt.source==='delivery'?'Received':'Starting inventory recorded'}: ${receipt.received_at || 'Not recorded'}`),
      element('p',`Archived: ${new Date(receipt.archived_at).toLocaleString()}`));
    if(receipt.supplier) card.append(element('p',`Supplier: ${receipt.supplier}`));
    if(receipt.received_by) card.append(element('p',`Received by: ${receipt.received_by}`));
    if(receipt.order_reference) card.append(element('p',`Order reference: ${receipt.order_reference}`));
    if(receipt.notes) card.append(element('p',receipt.notes));
    return card;
  }
  function setupSearch() {
    const form=document.getElementById('storageInventorySearch');
    if(!form) return;
    const input=form.querySelector('input'),submit=form.querySelector('button');
    const dialog=element('dialog');
    dialog.className='storage-search-results';
    dialog.setAttribute('aria-labelledby','inventorySearchResultsTitle');
    form.after(dialog);
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      const keyword=input.value.trim();
      if(!keyword) { input.reportValidity();return; }
      const search=keyword.toLowerCase();
      submit.disabled=true;
      try {
        const current=await request('/storage-locations?view=current');
        const groups=current.map(location=>({location,matches:location.items.filter(item=>
          [item.item_name,item.original_description,item.standard_item_name,item.original_supplier,item.category || 'Needs classification',item.notes]
            .some(value=>String(value ?? '').toLowerCase().includes(search)))})).filter(group=>group.matches.length);
        const count=groups.reduce((sum,group)=>sum+group.matches.length,0);
        const title=element('h2','Inventory Search Results');title.id='inventorySearchResultsTitle';
        const close=element('button','Close Results');close.type='button';close.onclick=()=>dialog.close();
        dialog.replaceChildren(title,element('p',keyword+' · '+count+' matching records · '+groups.length+' locations'),close);
        if(!count)dialog.append(element('p','No current inventory matches this keyword.'));
        for(const {location,matches} of groups) {
          const group=element('section');group.append(element('h3',location.name));
          for(const item of matches) {
            const card=element('article');
            const name=item.standard_item_name || item.item_name;
            card.append(element('h4',name),element('p',location.name+' · '+(item.quantity ?? 'Quantity unavailable')+' '+(item.unit || '')+
              (item.units_per_package==null?'':' · '+item.units_per_package+' items per package')));
            if(item.original_description && item.original_description!==name) card.append(element('p','Original description: '+item.original_description));
            card.append(element('p',item.category || 'Needs classification'));
            if(item.source==='delivery' && item.placed_at)card.append(element('p','Received '+item.placed_at));
            if(item.original_supplier)card.append(element('p','Supplier: '+item.original_supplier));
            if(item.notes)card.append(element('p',item.notes));
            const view=element('button','View in Location');view.type='button';
            view.setAttribute('aria-label','View in Location: '+name+' · '+location.name);
            view.onclick=()=>{
              dialog.close();
              locations=current;
              expanded.add(location.id+':'+(item.category || 'unclassified'));
              render();
              const row=[...document.querySelectorAll('#storageCards [data-storage-record]')]
                .find(row=>row.dataset.storageRecord===location.id+':'+item.source+':'+item.id);
              if(row) {
                row.classList.add('storage-search-highlight');
                row.scrollIntoView({block:'center'});
                row.focus({preventScroll:true});
              }
            };
            card.append(view);group.append(card);
          }
          dialog.append(group);
        }
        dialog.showModal();
        close.focus();
      }catch(error){document.getElementById('storageStatus').textContent=error.message;}
      finally {submit.disabled=false;}
    });
  }
  function render() {
    const container = document.getElementById('storageCards');
    if (!container) return;
    container.replaceChildren();
    locations.forEach(location => {
      const card = element('article');
      card.className = 'storage-card';
      card.append(element('h3', location.name), element('p', `${location.items.length} item records`));
      const roomActions = element('div');
      roomActions.className = 'storage-actions';
      const roomDestination = destinationSelect(location, `Move all items from ${location.name} to`);
      const deleteRoom = element('button', 'Delete room');
      deleteRoom.type = 'button';
      deleteRoom.addEventListener('click', () => {
        if (location.items.length && !roomDestination.value) {
          document.getElementById('storageStatus').textContent = 'Choose where to move this room’s items before deleting it.';
          roomDestination.focus();
          return;
        }
        const destination = roomDestination.selectedOptions[0].textContent;
        if (!confirm(`Delete room "${location.name}"?${location.items.length ? ` All its items will move to "${destination}".` : ''}`)) return;
        changeStorage(deleteRoom, `/storage-locations/${location.id}/delete`,
          { location_id: roomDestination.value ? Number(roomDestination.value) : null }, 'Room deleted.');
      });
      if (location.items.length) roomActions.append(element('p', 'Consolidate this room by choosing where to move all its items:'), roomDestination);
      roomActions.append(deleteRoom);
      card.append(roomActions);
      const lists = new Map();
      [null, ...categories].forEach(category => {
        const items = location.items.filter(item => (item.category || null) === category);
        if (!category && !items.length) return;
        const group = element('details');
        group.className = category ? 'storage-category' : 'storage-category storage-unclassified';
        const groupKey = `${location.id}:${category || 'unclassified'}`;
        group.open = !category || expanded.has(groupKey);
        group.addEventListener('toggle', () => { if(group.open) expanded.add(groupKey); else expanded.delete(groupKey); });
        group.append(element('summary', `${category || 'Needs classification'} (${items.length})`));
        const list = element('ul');
        if (!items.length) list.append(element('li', 'No items in this category.'));
        group.append(list); lists.set(category,list);card.append(group);
      });
      location.items.forEach(item => {
        const row = element('li');
        row.dataset.storageRecord=location.id+':'+item.source+':'+item.id;
        row.tabIndex=-1;
        if (!item.category) { row.className='storage-unclassified-item'; row.append(element('strong','Needs classification')); }
        const categoryLabel=element('label','Classification');
        const categorySelect=element('select');
        categorySelect.setAttribute('aria-label', `Classification for ${item.item_name}`);
        categorySelect.add(new Option('Needs classification',''));
        categories.forEach(category=>categorySelect.add(new Option(category,category)));
        categorySelect.value=item.category || '';
        categorySelect.addEventListener('change',()=>changeStorage(categorySelect,
          `/storage-items/${item.source}/${item.id}/classification`,{category:categorySelect.value || null},'Classification saved.'));
        categoryLabel.append(categorySelect);row.append(categoryLabel);
        row.append(element('strong', item.standard_item_name || item.item_name), element('div', `${item.quantity ?? '—'} ${item.unit} · ${item.is_stock ? 'Current standard-item stock · created' : item.source === 'delivery' ? 'Received' : 'Manually placed'} ${item.placed_at || ''}`));
        if (item.original_description) row.append(element('p', `Original description: ${item.original_description}`));
        const packageQuantity = item.source === 'delivery' || /^(packages?|boxes|box|cases?|packs?)$/i.test(item.unit);
        if(!item.is_stock) row.append(element('p', item.units_per_package == null ? 'Items per package: not specified' : `Items per package: ${item.units_per_package}${packageQuantity ? ` · Total items: ${item.quantity * item.units_per_package}` : ''}`));
        if (item.notes) row.append(element('p', item.notes));
        const inventoryEdit = element('details');
        inventoryEdit.className = 'storage-inventory-editor';
        inventoryEdit.append(element('summary', 'Edit room inventory'));
        const inventoryForm = element('form');
        const quantityLabel = element('label', `Current quantity (${item.unit})`);
        const quantityInput = element('input'); quantityInput.type = 'number'; quantityInput.min = '0'; quantityInput.step = 'any'; quantityInput.required = true; quantityInput.value = item.quantity;
        quantityLabel.append(quantityInput);
        const unitsLabel = element('label', 'Items per package (optional)');
        const unitsInput = EquipmentInventory.unitsInput(item.units_per_package); unitsLabel.append(unitsInput);
        inventoryForm.append(quantityLabel);
        if(!item.is_stock) inventoryForm.append(unitsLabel);
        else row.append(element('p','Adjust the current balance here. Original delivery quantities are preserved under Receipt history.'));
        const standardSelect = EquipmentInventory.picker(item.standard_item_id);
        if (!item.is_stock && (item.source === 'manual' || typeof showAdminTab === 'function')) inventoryForm.append(standardSelect, EquipmentInventory.createButton(standardSelect));
        const inventorySave = element('button', 'Save inventory'); inventorySave.type = 'submit';
        const inventoryStatus = element('p'); inventoryStatus.setAttribute('role', 'status');
        inventoryForm.append(inventorySave, inventoryStatus);
        inventoryForm.addEventListener('submit', async event => {
          event.preventDefault(); inventorySave.disabled = true; inventoryStatus.textContent = 'Saving…';
          try {
            if(item.is_stock) await request(`/storage-stock/${item.id}/quantity`,{quantity:Number(quantityInput.value),expected_quantity:item.quantity});
            else await request(`/storage-items/${item.source}/${item.id}/inventory`, { quantity: Number(quantityInput.value), units_per_package: unitsInput.value === '' ? null : Number(unitsInput.value), standard_item_id: standardSelect.value ? Number(standardSelect.value) : null });
            if(item.source==='delivery' && standardSelect.value && Number(standardSelect.value)!==item.standard_item_id) {
              await request('/admin/inventory/mappings',{vendor:item.original_supplier || '',description:item.original_description || item.item_name,standard_item_id:Number(standardSelect.value)});
            }
            await refresh(); render();
          } catch (err) { inventoryStatus.textContent = err.message; inventorySave.disabled = false; }
        });
        inventoryEdit.append(inventoryForm); row.append(inventoryEdit);
        if(item.is_stock){
          const history=element('details');history.append(element('summary','Receipt history'));
          const receipts=stockReceipts.filter(receipt=>receipt.stock_id===item.id);
          receipts.forEach(receipt=>history.append(receiptCard(receipt)));
          row.append(history);
        }

        const actions = element('div');
        actions.className = 'storage-actions';
        const destination = destinationSelect(location, `Move ${item.item_name} to`);
        const move = element('button', 'Move item');
        move.type = 'button';
        move.disabled = true;
        destination.addEventListener('change', () => { move.disabled = !destination.value; });
        move.addEventListener('click', () => changeStorage(move,
          `/storage-items/${item.source}/${item.id}/move`, { location_id: Number(destination.value) }, 'Item moved.'));
        const remove = element('button', 'Delete item');
        remove.type = 'button';
        remove.addEventListener('click', () => {
          if (!confirm(`Remove "${item.item_name}" from "${location.name}"?${item.source === 'delivery' ? ' Its delivery history will be kept.' : ''}`)) return;
          changeStorage(remove, `/storage-items/${item.source}/${item.id}/delete`, {}, 'Item removed.');
        });
        const archive = element('button', 'Archive item'); archive.type='button';
        archive.addEventListener('click',()=>{
          if (!confirm(`Archive "${item.item_name}"? Its last location and dates will be kept in Archived items.`)) return;
          changeStorage(archive, `/storage-items/${item.source}/${item.id}/archive`, {}, 'Item archived.');
        });
        actions.append(destination, move, archive, remove);
        row.append(actions);
        lists.get(item.category || null).append(row);
      });

      const details = element('details');
      details.append(element('summary', 'Add item to this location'));
      const form = element('form');
      const rows=element('div');
      const addRow=()=>{
        const row=element('fieldset');row.className='storage-entry-row';row.append(element('legend','Item'));
        const inputs={};
        const standard=EquipmentInventory.picker();
        row.append(element('label','Equipment and Ingredient Inventory item'),standard,
          EquipmentInventory.createButton(standard,item=>{inputs.item_name.value=item.name;}));
        standard.addEventListener('change',()=>{if(standard.value)inputs.item_name.value=standard.selectedOptions[0].textContent;});
        [['item_name','Item name','text'],['quantity','Quantity','number'],['unit','Unit (e.g. boxes, units, lbs)','text'],['notes','Notes (optional)','text']].forEach(([key,label,type])=>{
          const wrapper=element('label',label),input=element('input');input.type=type;input.required=key!=='notes';
          input.maxLength=key==='notes'?4000:key==='unit'?60:200;
          if(type==='number'){input.min='0.000001';input.step='any';}
          inputs[key]=input;wrapper.append(input);row.append(wrapper);
        });
        const units=EquipmentInventory.unitsInput(),unitsLabel=element('label','Items per package (optional)');unitsLabel.append(units);row.append(unitsLabel);
        const category=element('select'),categoryLabel=element('label','Classification');category.setAttribute('aria-label','Classification');category.add(new Option('Needs classification',''));
        categories.forEach(value=>category.add(new Option(value,value)));categoryLabel.append(category);row.append(categoryLabel);
        const remove=element('button','Remove row');remove.type='button';remove.addEventListener('click',()=>{if(rows.children.length>1)row.remove();});row.append(remove);
        row.read=()=>({item_name:inputs.item_name.value,quantity:Number(inputs.quantity.value),unit:inputs.unit.value,notes:inputs.notes.value,
          standard_item_id:standard.value?Number(standard.value):null,units_per_package:units.value===''?null:Number(units.value),category:category.value||null});
        rows.append(row);
      };
      const another=element('button','Add another item');another.type='button';another.addEventListener('click',addRow);
      const save=element('button','Add items');save.type='submit';
      const status=element('p');status.setAttribute('role','status');form.append(rows,another,save,status);addRow();
      let saving=false;
      form.addEventListener('submit',async event=>{
        event.preventDefault();if(saving)return;
        const items=Array.from(rows.children,row=>row.read());saving=true;
        form.querySelectorAll('input,select,button').forEach(control=>control.disabled=true);status.textContent='Saving items…';
        try {
          await request('/storage-items',{location_id:location.id,items});
          rows.replaceChildren();addRow();status.textContent='Items saved.';
          try {await refresh();render();}catch(error){status.textContent='Items saved. Use Refresh to reload the room.';}
        }catch(error){status.textContent=error.message;}
        finally{saving=false;form.querySelectorAll('input,select,button').forEach(control=>control.disabled=false);}
      });
      details.append(form);
      card.append(details);
      container.append(card);
    });
    const receiptsPanel=element('details');receiptsPanel.className='storage-card storage-archives';
    receiptsPanel.append(element('summary',`Archived delivery / starting inventory records (${stockReceipts.length})`));
    stockReceipts.forEach(receipt=>receiptsPanel.append(receiptCard(receipt)));container.append(receiptsPanel);
    const archivePanel=element('details'); archivePanel.className='storage-card storage-archives';
    archivePanel.open=expanded.has('archives');
    archivePanel.addEventListener('toggle',()=>{if(archivePanel.open)expanded.add('archives');else expanded.delete('archives');});
    archivePanel.append(element('summary', `Archived items (${archives.length})`));
    const search=element('input');search.type='search';search.placeholder='Search archived items or locations';search.setAttribute('aria-label','Search archived items');
    const archiveList=element('div');
    const renderArchives=()=>{
      archiveList.replaceChildren();
      const term=search.value.trim().toLowerCase();
      const matches=archives.filter(item=>`${item.item_name} ${item.last_location} ${item.category || ''}`.toLowerCase().includes(term));
      if(!matches.length) archiveList.append(element('p','No archived items match.'));
      matches.forEach(item=>{
        const row=element('article');row.className='storage-archive-item';
        row.append(element('h4',item.item_name),element('p',`Classification: ${item.category || 'Not classified'}`),
          element('p',`Last location: ${item.last_location}`),element('p',`Received: ${item.received_at || 'Not recorded'}`),
          element('p',`Archived: ${new Date(item.archived_at).toLocaleString()}`));
        if(item.source==='manual') row.append(element('p',`Placed in inventory: ${item.placed_at || 'Not recorded'}`));
        archiveList.append(row);
      });
    };
    search.addEventListener('input',renderArchives);archivePanel.append(search,archiveList);renderArchives();container.append(archivePanel);
  }
  async function load() {
    const status = document.getElementById('storageStatus');
    status.textContent = 'Loading locations…';
    try { await refresh(); render(); status.textContent = ''; }
    catch (error) { status.textContent = error.message; }
  }
  setupSearch();
  document.querySelectorAll('[data-storage-location]').forEach(bind);
  function prepare() {
    return refresh().catch(error => { document.getElementById('storageStatus').textContent = error.message; });
  }
  if (document.body.dataset.appShell !== 'admin') prepare();
  return { prepare, load, addLocation, createSelect, print: () => StoragePrint.open(locations) };
})();
