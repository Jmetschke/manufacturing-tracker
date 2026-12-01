module.exports = ({ runSql, allSql, getSql, withTransaction }) => {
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
  const instanceFields = ['definition_id', 'location_id', 'quantity', 'unit', 'lot', 'expiration', 'container', 'status', 'notes', 'supplier', 'received'];
  const insert = (table, fields, values, tx) =>
    getSql(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')}) RETURNING id`, values, tx);
  async function initialize() {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS bulk_rooms (id INTEGER PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE)`,
      `CREATE TABLE IF NOT EXISTS bulk_locations (id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES bulk_rooms,
        name TEXT NOT NULL COLLATE NOCASE, code TEXT NOT NULL DEFAULT '', display_order INTEGER NOT NULL DEFAULT 0, UNIQUE(room_id,name))`,
      `CREATE TABLE IF NOT EXISTS bulk_definition_details (definition_id INTEGER PRIMARY KEY REFERENCES standard_items,
        description TEXT NOT NULL, category TEXT NOT NULL, sku TEXT NOT NULL, supplier TEXT NOT NULL, archived INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS bulk_instances (id INTEGER PRIMARY KEY, definition_id INTEGER NOT NULL REFERENCES standard_items,
        location_id INTEGER NOT NULL REFERENCES bulk_locations, quantity REAL NOT NULL CHECK(quantity >= 0), unit TEXT NOT NULL,
        lot TEXT NOT NULL, expiration TEXT NOT NULL, container TEXT NOT NULL, status TEXT NOT NULL, notes TEXT NOT NULL,
        supplier TEXT NOT NULL, received TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
      `CREATE TABLE IF NOT EXISTS bulk_movements (id INTEGER PRIMARY KEY, instance_id INTEGER NOT NULL REFERENCES bulk_instances,
        from_location TEXT, to_location TEXT NOT NULL, quantity REAL NOT NULL, unit TEXT NOT NULL, action TEXT NOT NULL,
        moved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
      'CREATE INDEX IF NOT EXISTS bulk_instance_location ON bulk_instances(location_id, archived)',
      'CREATE INDEX IF NOT EXISTS bulk_instance_definition ON bulk_instances(definition_id, archived, location_id)',
      'CREATE INDEX IF NOT EXISTS bulk_instance_archive ON bulk_instances(archived)',
      'CREATE INDEX IF NOT EXISTS bulk_location_room ON bulk_locations(room_id, display_order)',
      'CREATE INDEX IF NOT EXISTS bulk_movement_instance ON bulk_movements(instance_id, id)'
    ]) await runSql(sql);
  }

  const locationLabel = "l.name";
  const locationJoin = 'JOIN bulk_locations l ON l.id = i.location_id JOIN bulk_rooms r ON r.id = l.room_id';
  async function search(query) {
    const filters = [], params = [];
    function where(sql, value) { filters.push(sql); params.push(value); }
    const archived = query.archived || 'active';
    if (!['active', 'archived', 'all'].includes(archived)) throw fail('Invalid archive filter.');
    if (archived !== 'all') where('i.archived = ?', Number(archived === 'archived'));
    for (const [field, column] of [['definition', 'i.definition_id'], ['room', 'l.room_id'], ['location', 'i.location_id']]) {
      if (query[field]) where(`${column} = ?`, id(query[field]));
    }
    for (const [field, column] of [['category', 'd.category'], ['status', 'i.status'], ['lot', 'i.lot']]) {
      const value = text(query[field]);
      if (value) where(`instr(lower(${column}), lower(?)) > 0`, value);
    }
    if (query.expiration) where("i.expiration <> '' AND i.expiration <= ?", date(query.expiration));
    const keyword = text(query.keyword);
    if (keyword) {
      const columns = ['s.name', 'd.description', 'd.category', 'd.sku', 'i.lot', 'i.container', 'i.notes', 'i.supplier', 'd.supplier', 'r.name', 'l.name', 'l.code'];
      filters.push('(' + columns.map(col => `instr(lower(${col}), lower(?)) > 0`).join(' OR ') + ')');
      params.push(...columns.map(() => keyword));
    }
    const sort = new Map([
      ['location', 'l.name COLLATE NOCASE'], ['item', 's.name COLLATE NOCASE'],
      ['expiration', "i.expiration = '', i.expiration"], ['quantity', 'i.quantity DESC'],
      ['received', 'i.received DESC'], ['updated', 'i.updated_at DESC']
    ]).get(query.sort) || 'l.name COLLATE NOCASE';
    return allSql(`SELECT i.*, s.name AS item_name, d.category, d.description, d.sku, l.name AS location_name, l.code,
      r.id AS room_id, r.name AS room_name FROM bulk_instances i ${locationJoin}
      JOIN standard_items s ON s.id = i.definition_id LEFT JOIN bulk_definition_details d ON d.definition_id = s.id
      ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''} ORDER BY ${sort}, i.id`, params);
  }

  async function location(value, tx) {
    const row = await getSql(`SELECT l.id, ${locationLabel} AS label FROM bulk_locations l JOIN bulk_rooms r ON r.id = l.room_id WHERE l.id = ?`, [id(value)], tx);
    if (!row) throw fail('Choose an existing location.');
    return row;
  }
  async function definition(value, tx, current) {
    const row = await getSql(`SELECT s.id FROM standard_items s LEFT JOIN bulk_definition_details d ON d.definition_id = s.id
      WHERE s.id = ? AND (coalesce(d.archived,0) = 0 OR s.id = ?)`, [id(value), current ?? null], tx);
    if (!row) throw fail('Choose an active item definition.');
    return row.id;
  }
  async function log(instance, from, to, amount, unit, action, tx) {
    await insert('bulk_movements', ['instance_id', 'from_location', 'to_location', 'quantity', 'unit', 'action'],
      [instance, from, to, amount, unit, action], tx);
  }
  async function saveInstance(body, current, tx) {
    const target = await location(body.location_id, tx);
    const values = [
      await definition(body.definition_id, tx, current?.definition_id), target.id, quantity(body.quantity), required(body.unit),
      text(body.lot), date(body.expiration), text(body.container), text(body.status), text(body.notes, 4000),
      text(body.supplier), date(body.received)
    ];
    if (!current) {
      const { id: created } = await insert('bulk_instances', instanceFields, values, tx);
      await log(created, null, target.label, values[2], values[3], 'Created', tx);
      return;
    }
    await update(current.id, instanceFields.map(field => field + ' = ?').join(', '), values, tx);
    if (target.id !== current.location_id) await log(current.id, current.label, target.label, values[2], values[3], 'Moved', tx);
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
        allSql(`SELECT s.id, s.name, d.description, d.category, d.sku, d.supplier, coalesce(d.archived,0) AS archived
          FROM standard_items s LEFT JOIN bulk_definition_details d ON d.definition_id = s.id ORDER BY s.name COLLATE NOCASE`)
      ]);
      return { rooms, locations, definitions };
    });
    route('get', '/instances', req => search(req.query));
    route('get', '/history/:id', req => allSql('SELECT * FROM bulk_movements WHERE instance_id = ? ORDER BY id DESC', [id(req.params.id)]));
    route('post', '/room', ({body}) => body.id
      ? runSql('UPDATE bulk_rooms SET name = ? WHERE id = ?', [required(body.name), id(body.id)])
      : insert('bulk_rooms', ['name'], [required(body.name)]));
    route('post', '/location', ({body}) => withTransaction(async tx => {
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
    route('post', '/definition', ({body}) => withTransaction(async tx => {
      const name = required(body.name);
      const key = name.toLowerCase();
      let definitionId;
      if (body.id) {
        definitionId = id(body.id);
        if (!await getSql('SELECT id FROM standard_items WHERE id = ?', [definitionId], tx)) throw fail('Item definition no longer exists.', 404);
        await runSql('UPDATE standard_items SET name = ?, name_key = ? WHERE id = ?', [name, key, definitionId], tx);
      } else definitionId = (await insert('standard_items', ['name', 'name_key'], [name, key], tx)).id;
      await runSql(`INSERT INTO bulk_definition_details VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(definition_id) DO UPDATE
        SET description = excluded.description, category = excluded.category, sku = excluded.sku,
        supplier = excluded.supplier, archived = excluded.archived`,
      [definitionId, text(body.description, 4000), text(body.category), text(body.sku), text(body.supplier), Number(body.archived === true)], tx);
    }));
    route('post', '/instances', ({body}) => withTransaction(tx => saveInstance(body, null, tx)));
    route('post', '/move', ({body}) => withTransaction(async tx => {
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
    route('post', '/instances/:id/:action', ({body, params}) => withTransaction(async tx => {
      const item = await current({ id: params.id, revision: body.revision }, tx);
      switch (params.action) {
        case 'edit': return saveInstance(body, item, tx);
        case 'notes': return update(item.id, 'notes = ?', [text(body.notes, 4000)], tx).then(() => undefined);
        case 'quantity': return update(item.id, 'quantity = ?', [quantity(body.quantity)], tx).then(() => undefined);
        case 'archive': return update(item.id, 'archived = 1', [], tx).then(() => undefined);
        case 'duplicate': {
          const copy = await insert('bulk_instances', instanceFields, instanceFields.map(field => item[field]), tx);
          return log(copy.id, item.label, item.label, item.quantity, item.unit, 'Duplicated', tx);
        }
        case 'split': {
          const amount = quantity(body.quantity);
          if (amount <= 0 || amount >= item.quantity) throw fail('Enter an amount greater than zero and smaller than the current quantity.');
          const target = await location(body.location_id, tx);
          const split = { ...item, quantity: amount, location_id: target.id, container: text(body.container) };
          const copy = await insert('bulk_instances', instanceFields, instanceFields.map(field => split[field]), tx);
          await update(item.id, 'quantity = ?', [item.quantity - amount], tx);
          await log(item.id, item.label, target.label, amount, item.unit, 'Split out', tx);
          return log(copy.id, item.label, target.label, amount, item.unit, 'Split in', tx);
        }
        default: throw fail('Unknown inventory action.', 404);
      }
    }));
  }
  return { initialize, register };
};
