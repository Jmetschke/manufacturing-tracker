const {createHash}=require('node:crypto');
const {uuid}=require('./production-identity');
const { setTimeout: delay } = require('node:timers/promises');

module.exports = ({ runSql, allSql, getSql, withTransaction, auditSaved }) => {
  function isWriteContention(error) {
    return /^SQLITE_(BUSY|LOCKED)(_|$)/.test(error.code || '');
  }

  async function write(operation) {
    // Retry only lock errors. A transport error can leave the commit outcome unknown.
    for (const pause of [0, 80, 180, 400, 800]) {
      if (pause) await delay(pause + Math.floor(Math.random() * 40));
      try {
        return await withTransaction(operation);
      } catch (error) {
        if (!isWriteContention(error)) throw error;
        if (pause === 800) throw fail('Inventory is busy. Your changes are still in the form. Try saving again.', 503);
      }
    }
  }

  const fail = (message, status = 400) => Object.assign(new Error(message), { status });
  const id = value => {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 1) throw fail('Invalid record ID.');
    return number;
  };
  const text = (value, max = 200) => {
    if (value == null) return '';
    if (typeof value !== 'string' || value.length > max) throw fail('Invalid text field.');
    return value.trim();
  };
  const date = value => {
    const day = text(value, 10);
    if (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) ||
        !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)) throw fail('Invalid date.');
    return day;
  };
  const quantity = value => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) throw fail('Enter a valid quantity.');
    return value;
  };
  const required = value => {
    const name = text(value);
    if (!name) throw fail('Enter a name or unit.');
    return name;
  };
  const instanceFields = ['definition_id', 'location_id', 'batch_date', 'quantity', 'lot', 'expiration', 'notes', 'supplier', 'received'];
  const copyFields = [...instanceFields, 'unit'];
  async function insert(table, fields, values, tx) {
    const result = await runSql(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`, values, tx);
    return { id: result.lastID };
  }
  const createInstances = table => `CREATE TABLE IF NOT EXISTS ${table} (
    id INTEGER PRIMARY KEY, definition_id INTEGER NOT NULL REFERENCES bulk_definitions,
    location_id INTEGER NOT NULL REFERENCES bulk_locations, batch_date TEXT NOT NULL DEFAULT '',
    quantity REAL CHECK(quantity >= 0), unit TEXT NOT NULL DEFAULT '',
    lot TEXT NOT NULL, expiration TEXT NOT NULL, container TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL,
    supplier TEXT NOT NULL, received TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`;
  const createMovements = (table, instances) => `CREATE TABLE IF NOT EXISTS ${table} (
    id INTEGER PRIMARY KEY, instance_id INTEGER NOT NULL REFERENCES ${instances},
    from_location TEXT, to_location TEXT NOT NULL, quantity REAL, unit TEXT NOT NULL, action TEXT NOT NULL,
    moved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`;

  async function migrateSharedDefinitions(tx) {
    // Keep IDs and copy only definitions explicitly managed or used in Bulk Inventory.
    await runSql(`INSERT INTO bulk_definitions (id, name, name_key, description, category, sku, supplier, archived)
      SELECT s.id, s.name, s.name_key, coalesce(d.description, ''), coalesce(d.category, ''), coalesce(d.sku, ''),
        coalesce(d.supplier, ''), coalesce(d.archived, 0)
      FROM standard_items s LEFT JOIN bulk_definition_details d ON d.definition_id = s.id
      WHERE d.definition_id IS NOT NULL OR EXISTS (SELECT 1 FROM bulk_instances i WHERE i.definition_id = s.id)`, [], tx);
    await rebuildInstances(tx);
    await runSql('DROP TABLE bulk_definition_details', [], tx);
  }

  async function rebuildInstances(tx) {
    await runSql(createInstances('bulk_instances_migrating'), [], tx);
    await runSql(createMovements('bulk_movements_migrating', 'bulk_instances_migrating'), [], tx);
    const fields = ['id', ...copyFields.filter(field => field !== 'batch_date'), 'container', 'status', 'archived', 'revision', 'updated_at'].join(', ');
    await runSql(`INSERT INTO bulk_instances_migrating (${fields}) SELECT ${fields} FROM bulk_instances`, [], tx);
    const historyFields = 'id, instance_id, from_location, to_location, quantity, unit, action, moved_at';
    await runSql(`INSERT INTO bulk_movements_migrating (${historyFields}) SELECT ${historyFields} FROM bulk_movements`, [], tx);
    await runSql('DROP TABLE bulk_movements', [], tx);
    await runSql('DROP TABLE bulk_instances', [], tx);
    await runSql('ALTER TABLE bulk_instances_migrating RENAME TO bulk_instances', [], tx);
    await runSql('ALTER TABLE bulk_movements_migrating RENAME TO bulk_movements', [], tx);
  }

  async function initialize() {
    await withTransaction(async tx => {
      await runSql(`CREATE TABLE IF NOT EXISTS bulk_rooms (id INTEGER PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE)`, [], tx);
      await runSql(`CREATE TABLE IF NOT EXISTS bulk_locations (id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES bulk_rooms,
        name TEXT NOT NULL COLLATE NOCASE, code TEXT NOT NULL DEFAULT '', display_order INTEGER NOT NULL DEFAULT 0, UNIQUE(room_id,name))`, [], tx);
      await runSql(`CREATE TABLE IF NOT EXISTS bulk_definitions (id INTEGER PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL, category TEXT NOT NULL, sku TEXT NOT NULL, supplier TEXT NOT NULL, archived INTEGER NOT NULL)`, [], tx);
      if (await getSql("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bulk_definition_details'", [], tx)) {
        await migrateSharedDefinitions(tx);
      } else {
        await runSql(createInstances('bulk_instances'), [], tx);
        await runSql(createMovements('bulk_movements', 'bulk_instances'), [], tx);
        const columns = await allSql('PRAGMA table_info(bulk_instances)', [], tx);
        if (!columns.some(column => column.name === 'batch_date')) await rebuildInstances(tx);
      }
    });
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS bulk_audits (
        id INTEGER PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('location','definition')),
        scope_id INTEGER NOT NULL, scope_name TEXT NOT NULL, instance_count INTEGER NOT NULL,
        finding_count INTEGER NOT NULL, findings TEXT NOT NULL,
        saved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
      'CREATE TABLE IF NOT EXISTS bulk_inventory_submissions (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, instance_ids TEXT NOT NULL)',
      'CREATE INDEX IF NOT EXISTS bulk_instance_location ON bulk_instances(location_id, archived)',
      'CREATE INDEX IF NOT EXISTS bulk_instance_definition ON bulk_instances(definition_id, archived, location_id)',
      'CREATE INDEX IF NOT EXISTS bulk_instance_archive ON bulk_instances(archived)',
      'CREATE INDEX IF NOT EXISTS bulk_location_room ON bulk_locations(room_id, display_order)',
      'CREATE INDEX IF NOT EXISTS bulk_movement_instance ON bulk_movements(instance_id, id)'
    ]) await runSql(sql);
  }

  async function importReportItems() {
    const names = require('./bulk-inventory-report-items.json');
    const report = 'distru-inventory-valuation-34fa8f37-47ec-41cd-a528-a421a51306dd';
    await withTransaction(async tx => {
      await runSql('CREATE TABLE IF NOT EXISTS bulk_catalog_imports (report TEXT PRIMARY KEY)', [], tx);
      const pending = await runSql('INSERT INTO bulk_catalog_imports (report) VALUES (?) ON CONFLICT DO NOTHING', [report], tx);
      if (!pending.changes) return;
      const rows = names.map(() => "(?, ?, '', '', '', '', 0)").join(', ');
      await runSql(`INSERT INTO bulk_definitions (name, name_key, description, category, sku, supplier, archived)
        VALUES ${rows} ON CONFLICT(name_key) DO NOTHING`, names.flatMap(name => [name, name.toLowerCase()]), tx);
    });
  }

  const locationLabel = "l.name";
  const locationJoin = 'JOIN bulk_locations l ON l.id = i.location_id JOIN bulk_rooms r ON r.id = l.room_id';
  async function search(query, tx) {
    const filters = [], params = [];
    function where(sql, value) { filters.push(sql); params.push(value); }
    const archived = query.archived || 'active';
    if (!['active', 'archived', 'all'].includes(archived)) throw fail('Invalid archive filter.');
    if (archived !== 'all') where('i.archived = ?', Number(archived === 'archived'));
    for (const [field, column] of [['definition', 'i.definition_id'], ['room', 'l.room_id'], ['location', 'i.location_id']]) {
      if (query[field]) where(`${column} = ?`, id(query[field]));
    }
    for (const [field, column] of [['category', 'd.category'], ['lot', 'i.lot']]) {
      const value = text(query[field]);
      if (value) where(`instr(lower(${column}), lower(?)) > 0`, value);
    }
    if (query.expiration) where("i.expiration <> '' AND i.expiration <= ?", date(query.expiration));
    const keyword = text(query.keyword);
    if (keyword) {
      const columns = ['d.name', 'd.description', 'd.category', 'd.sku', 'i.lot', 'i.batch_date', 'i.notes', 'i.supplier', 'd.supplier', 'r.name', 'l.name', 'l.code'];
      filters.push('(' + columns.map(col => `instr(lower(${col}), lower(?)) > 0`).join(' OR ') + ')');
      params.push(...columns.map(() => keyword));
    }
    const sort = new Map([
      ['location', 'l.name COLLATE NOCASE'], ['item', 'd.name COLLATE NOCASE'],
      ['expiration', "i.expiration = '', i.expiration"], ['quantity', 'i.quantity DESC'],
      ['received', 'i.received DESC'], ['updated', 'i.updated_at DESC']
    ]).get(query.sort) || 'l.name COLLATE NOCASE';
    return allSql(`SELECT i.id, ${instanceFields.map(field => 'i.' + field).join(', ')}, i.unit, i.archived, i.revision, i.updated_at, d.name AS item_name, d.category, d.description, d.sku, l.name AS location_name, l.code,
      r.id AS room_id, r.name AS room_name FROM bulk_instances i ${locationJoin}
      JOIN bulk_definitions d ON d.id = i.definition_id
      ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''} ORDER BY ${sort}, i.id`, params, tx);
  }

  async function location(value, tx) {
    const row = await getSql(`SELECT l.id, ${locationLabel} AS label FROM bulk_locations l JOIN bulk_rooms r ON r.id = l.room_id WHERE l.id = ?`, [id(value)], tx);
    if (!row) throw fail('Choose an existing location.');
    return row;
  }
  async function log(instance, from, to, amount, unit, action, tx) {
    await insert('bulk_movements', ['instance_id', 'from_location', 'to_location', 'quantity', 'unit', 'action'],
      [instance, from, to, amount, unit, action], tx);
  }
  async function saveInstance(body, current, tx) {
    const destination = id(body.location_id);
    const definitionId = id(body.definition_id);
    const batchDate = date(body.batch_date);
    const amount = body.quantity == null ? null : quantity(body.quantity);
    const values = [
      definitionId, destination, batchDate, amount,
      text(body.lot), date(body.expiration), text(body.notes, 4000), text(body.supplier), date(body.received)
    ];
    const references = await getSql(`SELECT
      (SELECT name FROM bulk_locations WHERE id = ?) AS location_name,
      EXISTS (SELECT 1 FROM bulk_definitions WHERE id = ? AND (archived = 0 OR id = ?)) AS valid_definition`,
      [destination, definitionId, current?.definition_id ?? null], tx);
    if (references.location_name == null) throw fail('Choose an existing location.');
    if (!references.valid_definition) throw fail('Choose an active item definition.');
    if (!current) {
      const { id: created } = await insert('bulk_instances', instanceFields, values, tx);
      await log(created, null, references.location_name, amount, '', 'Created', tx);
      return created;
    }
    await update(current.id, instanceFields.map(field => field + ' = ?').join(', '), values, tx);
    if (destination !== current.location_id) await log(current.id, current.label, references.location_name, amount, current.unit, 'Moved', tx);
  }
  function update(record, assignments, values, tx) {
    return runSql(`UPDATE bulk_instances SET ${assignments}, revision = revision + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`, [...values, record], tx);
  }
  async function current(ref, tx) {
    const row = await getSql(`SELECT i.*, ${locationLabel} AS label FROM bulk_instances i ${locationJoin} WHERE i.id = ?`, [id(ref.id)], tx);
    if (!row || row.archived || row.revision !== ref.revision) throw fail('Inventory changed. Refresh and try again.', 409);
    return row;
  }

  async function saveAudit(body, tx) {
    const { scope, entries } = body;
    if (!['location', 'definition'].includes(scope) || !Array.isArray(entries) || !entries.length) {
      throw fail('Choose a room or bulk item with inventory to audit.');
    }
    const scopeId = id(body.scope_id);
    const group = await getSql(scope === 'location'
      ? 'SELECT name FROM bulk_locations WHERE id = ?'
      : 'SELECT name FROM bulk_definitions WHERE id = ?', [scopeId], tx);
    if (!group) throw fail('The selected audit group no longer exists.', 404);
    const submitted = new Map();
    for (const entry of entries) {
      const instance = id(entry?.id);
      if (submitted.has(instance) || !Number.isSafeInteger(entry.revision)) throw fail('Invalid audit entries.');
      submitted.set(instance, { revision: entry.revision, finding: text(entry.finding, 4000) });
    }
    const instances = await search({ [scope]: scopeId }, tx);
    if (instances.length !== submitted.size || instances.some(item => submitted.get(item.id)?.revision !== item.revision)) {
      throw fail('Inventory changed during this audit. Refresh the group and review it before saving.', 409);
    }
    const findings = instances.map(item => ({
      id: item.id, item_name: item.item_name, location_name: item.location_name,
      batch_date: item.batch_date, quantity: item.quantity, lot: item.lot, expiration: item.expiration,
      notes: item.notes, supplier: item.supplier, received: item.received,
      finding: submitted.get(item.id).finding || null
    }));
    const findingCount = findings.filter(item => item.finding).length;
    const { id: auditId } = await insert('bulk_audits', ['scope', 'scope_id', 'scope_name', 'instance_count', 'finding_count', 'findings'],
      [scope, scopeId, group.name, findings.length, findingCount, JSON.stringify(findings)], tx);
    return { id: auditId, scope_name: group.name, instance_count: findings.length, finding_count: findingCount };
  }

  async function saveMany(body,tx) {
    if(!uuid(body.request_id)||!Array.isArray(body.items)||!body.items.length||body.items.length>200)throw fail('Enter up to 200 inventory items.');
    const destination=id(body.location_id);
    const digest=createHash('sha256').update(JSON.stringify([destination,body.items])).digest('hex');
    const prior=await getSql('SELECT digest,instance_ids FROM bulk_inventory_submissions WHERE request_id=?',[body.request_id],tx);
    if(prior){
      if(prior.digest!==digest)throw fail('Submission ID already used. Refresh and try again.',409);
      return {ids:JSON.parse(prior.instance_ids)};
    }
    await location(destination,tx);
    const ids=[];
    for(const item of body.items){
      if(!item||typeof item!=="object"||Array.isArray(item))throw fail("Enter a valid inventory item.");
      let definitionId=item.definition_id;
      if(!definitionId){
        const name=required(item.item_name),key=name.toLowerCase();
        const existing=await getSql('SELECT id,archived FROM bulk_definitions WHERE name_key=?',[key],tx);
        if(existing?.archived)throw fail('This bulk item is archived. Restore it before using it.');
        definitionId=existing?.id;
        if(!definitionId){
          const created=await insert('bulk_definitions',['name','name_key','description','category','sku','supplier','archived'],[name,key,'','','','',0],tx);
          definitionId=created.id;
        }
      }
      ids.push(await saveInstance({...item,definition_id:definitionId,location_id:destination},null,tx));
    }
    await runSql('INSERT INTO bulk_inventory_submissions VALUES (?,?,?)',[body.request_id,digest,JSON.stringify(ids)],tx);
    return {ids};
  }

  function register(app) {
    const route = (method, path, handler) => app[method]('/bulk-inventory' + path, async (req, res) => {
      try { res.set('Cache-Control', 'no-store').json((await handler(req)) ?? { saved: true }); }
      catch (error) {
        const conflict = /UNIQUE constraint/i.test(error.message);
        if (!error.status && !conflict) console.error('Bulk inventory:', error.message);
        res.status(error.status || (conflict ? 409 : 500)).json({
          message: error.status ? error.message : conflict ? 'That name is already in use.' : 'Unable to access bulk inventory.'
        });
      }
    });
    route('get', '/catalog', async () => {
      const [rooms, locations, definitions] = await Promise.all([
        allSql('SELECT * FROM bulk_rooms ORDER BY name COLLATE NOCASE'),
        allSql('SELECT * FROM bulk_locations ORDER BY display_order, id'),
        allSql('SELECT id, name, description, category, sku, supplier, archived FROM bulk_definitions ORDER BY name COLLATE NOCASE')
      ]);
      return { rooms, locations, definitions };
    });
    route('get', '/instances', req => search(req.query));
    route('post', '/audits', async ({body}) => {
      const audit = await write(tx => saveAudit(body, tx));
      auditSaved?.(audit).catch(error => console.warn('Could not create bulk audit alert:', error.message));
      return { id: audit.id };
    });
    route('get', '/audits', () => allSql(`SELECT id, scope, scope_name, instance_count, finding_count, saved_at
      FROM bulk_audits ORDER BY id DESC LIMIT 50`));
    route('get', '/audits/:id', async req => {
      const audit = await getSql('SELECT * FROM bulk_audits WHERE id = ?', [id(req.params.id)]);
      if (!audit) throw fail('Audit no longer exists.', 404);
      return { ...audit, findings: JSON.parse(audit.findings) };
    });
    route('get', '/history/:id', req => allSql('SELECT * FROM bulk_movements WHERE instance_id = ? ORDER BY id DESC', [id(req.params.id)]));
    route('post', '/room', ({body}) => body.id
      ? runSql('UPDATE bulk_rooms SET name = ? WHERE id = ?', [required(body.name), id(body.id)])
      : insert('bulk_rooms', ['name'], [required(body.name)]));
    route('post', '/location', ({body}) => write(async tx => {
      const name = required(body.name);
      const order = body.display_order;
      if (order !== undefined && !Number.isSafeInteger(order)) throw fail('Enter a whole display order.');
      const record = body.id ? id(body.id) : null;
      const existing = record && await getSql('SELECT name, display_order FROM bulk_locations WHERE id = ?', [record], tx);
      if (record && !existing) throw fail('Location no longer exists.', 404);
      if (existing?.name.toLowerCase() !== name.toLowerCase() &&
          await getSql('SELECT id FROM bulk_locations WHERE name = ? COLLATE NOCASE', [name], tx)) {
        throw fail('That location name is already in use.', 409);
      }
      if (existing) {
        await runSql('UPDATE bulk_locations SET name = ?, display_order = ? WHERE id = ?', [name, order ?? existing.display_order, record], tx);
        return;
      }
      await runSql("INSERT OR IGNORE INTO bulk_rooms (name) VALUES ('Bulk Inventory')", [], tx);
      const room = await getSql("SELECT id FROM bulk_rooms WHERE name = 'Bulk Inventory'", [], tx);
      const next = await getSql('SELECT coalesce(max(display_order), 0) + 1 AS position FROM bulk_locations', [], tx);
      await insert('bulk_locations', ['room_id', 'name', 'display_order'], [room.id, name, order ?? next.position], tx);
    }));
    route('post', '/definition', ({body}) => write(async tx => {
      const name = required(body.name);
      const fields = ['name', 'name_key', 'description', 'category', 'sku', 'supplier', 'archived'];
      const values = [name, name.toLowerCase(), text(body.description, 4000), text(body.category), text(body.sku),
        text(body.supplier), Number(body.archived === true)];
      if (!body.id) return insert('bulk_definitions', fields, values, tx);
      const record = id(body.id);
      const updated = await runSql(`UPDATE bulk_definitions SET ${fields.map(field => field + ' = ?').join(', ')}
        WHERE id = ?`, [...values, record], tx);
      if (!updated.changes) throw fail('Bulk item no longer exists.', 404);
      return { id: record };
    }));
    route('post', '/instances', ({body}) => write(async tx => ({saved:true,id:await saveInstance(body,null,tx)})));
    route('post', '/instances/bulk', ({body}) => write(tx => saveMany(body,tx)));
    route('post', '/move', ({body}) => write(async tx => {
      if (!Array.isArray(body.instances) || !body.instances.length || body.instances.length > 500 ||
          new Set(body.instances.map(ref => id(ref?.id))).size !== body.instances.length) throw fail('Select up to 500 distinct inventory instances.');
      const target = await location(body.location_id, tx);
      for (const ref of body.instances) {
        const item = await current(ref, tx);
        if (target.id === item.location_id) continue;
        await update(item.id, 'location_id = ?', [target.id], tx);
        await log(item.id, item.label, target.label, item.quantity, item.unit, 'Moved', tx);
      }
    }));
    route('post', '/instances/:id/:action', ({body, params}) => write(async tx => {
      const item = await current({ id: params.id, revision: body.revision }, tx);
      switch (params.action) {
        case 'edit': return saveInstance(body, item, tx);
        case 'notes': return update(item.id, 'notes = ?', [text(body.notes, 4000)], tx).then(() => undefined);
        case 'quantity': return update(item.id, 'quantity = ?', [body.quantity == null ? null : quantity(body.quantity)], tx).then(() => undefined);
        case 'archive': return update(item.id, 'archived = 1', [], tx).then(() => undefined);
        case 'duplicate': {
          const copy = await insert('bulk_instances', copyFields, copyFields.map(field => item[field]), tx);
          return log(copy.id, item.label, item.label, item.quantity, item.unit, 'Duplicated', tx);
        }
        case 'split': {
          const amount = quantity(body.quantity);
          if (amount <= 0 || amount >= item.quantity) throw fail('Enter an amount greater than zero and smaller than the current quantity.');
          const target = await location(body.location_id, tx);
          const split = { ...item, quantity: amount, location_id: target.id };
          const copy = await insert('bulk_instances', copyFields, copyFields.map(field => split[field]), tx);
          await update(item.id, 'quantity = ?', [item.quantity - amount], tx);
          await log(item.id, item.label, target.label, amount, item.unit, 'Split out', tx);
          return log(copy.id, item.label, target.label, amount, item.unit, 'Split in', tx);
        }
        default: throw fail('Unknown inventory action.', 404);
      }
    }));
  }
  return { initialize, importReportItems, register };
};
