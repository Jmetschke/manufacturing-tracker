const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createClient } = require('@libsql/client');

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bulk-inventory-'));
  const url = 'file:' + join(directory, 'inventory.db');
  const client = createClient({ url });
  t.after(async () => {
    client.close();
    await rm(directory, { recursive: true, force: true });
  });
  const execute = (sql, args = [], tx = client) => tx.execute({ sql, args });
  await execute('CREATE TABLE standard_items (id INTEGER PRIMARY KEY, name TEXT, name_key TEXT UNIQUE)');
  const service = require('../server/bulk-inventory')({
    runSql: async (...args) => {
      const result = await execute(...args);
      return { lastID: Number(result.lastInsertRowid), changes: result.rowsAffected };
    },
    allSql: async (...args) => (await execute(...args)).rows,
    getSql: async (...args) => (await execute(...args)).rows[0],
    withTransaction: async callback => {
      const tx = await client.transaction('write');
      try {
        const result = await callback(tx);
        await tx.commit();
        return result;
      } catch (error) {
        await tx.rollback();
        throw error;
      } finally { tx.close(); }
    }
  });
  await execute('PRAGMA foreign_keys = ON');
  const routes = new Map();
  const register = method => (path, handler) => routes.set(method + ' ' + path, handler);
  service.register({ get: register('GET'), post: register('POST') });
  async function call(method, path, req = {}, expected = 200) {
    let code = 200, result;
    const response = {
      status(value) { code = value; return this; },
      set() { return this; },
      json(value) { result = value; }
    };
    await routes.get(method + ' /bulk-inventory' + path)({ body: {}, query: {}, ...req }, response);
    assert.equal(code, expected, result?.message);
    return result;
  }
  return { service, execute, call, url };
}

test('bulk inventory searches real instances and applies transactional moves and edits', async t => {
  const { service, execute, call } = await setup(t);
  await service.initialize();
  const post = (path, body) => call('POST', path, { body });
  const search = query => call('GET', '/instances', { query });
  const action = (item, action, values, expected) => call('POST', '/instances/:id/:action', {
    body: { revision: item.revision, ...values }, params: { id: item.id, action }
  }, expected);

  await post('/room', { name: 'Kitchen' });
  await post('/room', { name: 'Warehouse' });
  // Keep locations that were created with the previous room and code fields.
  await execute("INSERT INTO bulk_locations (room_id, name, code, display_order) VALUES (1, 'Shelf', 'K-1', 2), (2, 'Rack', 'W-2', 1)");
  await post('/location', { name: 'Supplies' });
  await post('/location', { id: 3, name: 'Supplies Cabinet' });
  await call('POST', '/location', { body: { name: 'SHELF' } }, 409);
  await execute("INSERT INTO standard_items VALUES (1, 'Cane Sugar', 'cane sugar'), (2, 'Received only', 'received only')");
  await post('/definition', { name: 'Cane Sugar', category: 'Ingredients', description: 'Granulated', sku: 'CS-08', supplier: 'Sweet Co' });
  await post('/definition', { name: 'Sugar Packaging', archived: true });
  const catalog = await call('GET', '/catalog');
  assert.deepEqual(catalog.locations.map(l => l.id), [2, 1, 3]);
  assert.equal(catalog.locations[2].name, 'Supplies Cabinet');
  assert.deepEqual(catalog.definitions.map(d => [d.name, d.archived]), [['Cane Sugar', 0], ['Sugar Packaging', 1]]);
  const base = { definition_id: 1, location_id: 1, quantity: 5, batch_date: '2026-11-30', lot: 'Lot-X', expiration: '2027-06-01' };
  await post('/instances', { ...base, notes: 'Keep upright' });
  await post('/instances', { ...base, notes: 'Open container', quantity: 2 });
  await post('/instances', { ...base, location_id: 2, quantity: 3, notes: 'Third container' });
  for (const keyword of ['sUGa', 'Lot-X', 'ingredients', 'granulated', 'cs-08', 'Sweet Co', '2026-11-30']) {
    assert.equal((await search({ keyword })).length, 3);
  }
  const matches = await search({ definition: '1' });
  assert.deepEqual(matches.map(i => i.room_name), ['Warehouse', 'Kitchen', 'Kitchen']);
  assert.deepEqual(matches.slice(1).map(i => i.notes), ['Keep upright', 'Open container']);
  for (const keyword of ['upright', 'Third container', 'Warehouse', 'W-2', 'Rack']) {
    assert.equal((await search({ keyword })).length, 1);
  }
  assert.equal((await search({ definition: '1', keyword: 'open', room: '1', location: '1', expiration: '2027-06-02' })).length, 1);
  assert.equal((await search({ keyword: "' OR 1=1 --" })).length, 0);

  await action(matches[1], 'notes', { notes: 'New note' });
  await action(matches[1], 'notes', { notes: 'Stale note' }, 409);
  const [edited] = await search({ keyword: 'new note' });
  await call('POST', '/move', { body: { location_id: 2, instances: [matches[2], matches[1]] } }, 409);
  assert.equal((await search({ room: '1' })).length, 2);
  await post('/move', { location_id: 2, instances: [edited, matches[2]] });
  const moved = await search({ definition: '1' });
  assert.deepEqual(moved.map(i => i.location_id), [2, 2, 2]);
  assert.deepEqual(moved.map(i => i.quantity), [5, 2, 3]);
  assert.equal(moved[0].notes, 'New note');
  const history = await call('GET', '/history/:id', { params: { id: edited.id } });
  assert.deepEqual([history[0].from_location, history[0].to_location], ['Shelf', 'Rack']);

  await action(moved[0], 'split', { quantity: 1, location_id: 1 });
  const [split] = await search({ room: '1', keyword: 'New note' });
  assert.equal(split.location_id, 1);
  assert.equal(split.quantity, 1);
  assert.equal(split.notes, 'New note');
  await action(split, 'duplicate', {});
  assert.equal((await search({ room: '1', keyword: 'New note' })).length, 2);
  await action(split, 'archive', {});
  assert.equal((await search({ room: '1', keyword: 'New note' })).length, 1);
  assert.equal((await search({ room: '1', keyword: 'New note', archived: 'archived' })).length, 1);
});

test('migration separates catalogs while preserving bulk instances and movement history', async t => {
  const { service, execute, call } = await setup(t);
  const statements = [
    'CREATE TABLE bulk_rooms (id INTEGER PRIMARY KEY, name TEXT)',
    'CREATE TABLE bulk_locations (id INTEGER PRIMARY KEY, room_id INTEGER REFERENCES bulk_rooms, name TEXT, code TEXT, display_order INTEGER)',
    'CREATE TABLE bulk_definition_details (definition_id INTEGER PRIMARY KEY REFERENCES standard_items, description TEXT, category TEXT, sku TEXT, supplier TEXT, archived INTEGER)',
    `CREATE TABLE bulk_instances (id INTEGER PRIMARY KEY, definition_id INTEGER REFERENCES standard_items,
      location_id INTEGER REFERENCES bulk_locations, quantity REAL, unit TEXT, lot TEXT, expiration TEXT, container TEXT,
      status TEXT, notes TEXT, supplier TEXT, received TEXT, archived INTEGER, revision INTEGER, updated_at TEXT)`,
    `CREATE TABLE bulk_movements (id INTEGER PRIMARY KEY, instance_id INTEGER REFERENCES bulk_instances,
      from_location TEXT, to_location TEXT, quantity REAL, unit TEXT, action TEXT, moved_at TEXT)`,
    "INSERT INTO standard_items VALUES (1, 'Received Only', 'received only'), (2, 'Bulk Stock', 'bulk stock'), (3, 'Bulk Catalog Only', 'bulk catalog only')",
    "INSERT INTO bulk_rooms VALUES (1, 'Warehouse')",
    "INSERT INTO bulk_locations VALUES (1, 1, 'Shelf', '', 1)",
    "INSERT INTO bulk_definition_details VALUES (3, 'A definition with no instances', 'Supplies', '', '', 0)",
    "INSERT INTO bulk_instances VALUES (5, 2, 1, 7, 'lb', '', '', '', '', 'Keep dry', '', '', 0, 3, '2026-11-30T10:00:00Z')",
    "INSERT INTO bulk_movements VALUES (9, 5, NULL, 'Shelf', 7, 'lb', 'Created', '2026-11-30T10:00:00Z')"
  ];
  for (const statement of statements) await execute(statement);
  await service.initialize();
  await service.initialize();
  assert.deepEqual((await call('GET', '/catalog')).definitions.map(d => d.name), ['Bulk Catalog Only', 'Bulk Stock']);
  const [instance] = await call('GET', '/instances');
  assert.deepEqual([instance.id, instance.definition_id, instance.location_id, instance.quantity, instance.notes, instance.revision],
    [5, 2, 1, 7, 'Keep dry', 3]);
  const [movement] = await call('GET', '/history/:id', { params: { id: 5 } });
  assert.deepEqual([movement.id, movement.instance_id, movement.to_location], [9, 5, 'Shelf']);
  await call('POST', '/definition', { body: { id: 2, name: 'Renamed Bulk Stock' } });
  await execute("INSERT INTO standard_items VALUES (4, 'New Receipt', 'new receipt')");
  const { id } = await call('POST', '/definition', { body: { name: 'New Bulk Item' } });
  await call('POST', '/instances', { body: { definition_id: id, location_id: 1, quantity: 2, batch_date: '2026-11-30' } });
  assert.deepEqual((await execute('SELECT name FROM standard_items ORDER BY id')).rows.map(row => row.name),
    ['Received Only', 'Bulk Stock', 'Bulk Catalog Only', 'New Receipt']);
  assert.deepEqual((await call('GET', '/catalog')).definitions.map(d => d.name),
    ['Bulk Catalog Only', 'New Bulk Item', 'Renamed Bulk Stock']);
  assert.deepEqual((await execute('PRAGMA foreign_key_check')).rows, []);
});

test('report import adds names once and preserves existing bulk catalog entries', async t => {
  const { service, execute, call } = await setup(t);
  await service.initialize();
  await call('POST', '/definition', { body: { name: 'powdered sugar', category: 'Ingredients', archived: true } });
  await service.importReportItems();
  const { definitions } = await call('GET', '/catalog');
  assert.equal(definitions.length, 139);
  assert.ok(definitions.some(item => item.name === 'Crimson Toro (Cranberry/Pomegrante) Abstrax Terps'));
  assert.ok(definitions.some(item => item.name === 'Pouch - Alpha Chunk 2-Pack'));
  const powder = definitions.find(item => item.name === 'powdered sugar');
  assert.deepEqual([powder.category, powder.archived], ['Ingredients', 1]);
  await call('POST', '/definition', { body: { id: powder.id, name: 'Sugar, powdered' } });
  await service.importReportItems();
  const updated = (await call('GET', '/catalog')).definitions;
  assert.equal(updated.length, 139);
  assert.ok(updated.some(item => item.name === 'Sugar, powdered'));
  assert.deepEqual(await call('GET', '/instances'), []);
  assert.deepEqual((await execute('SELECT id FROM standard_items')).rows, []);
});

test('inventory requires only a bulk item and location', async t => {
  const { service, call } = await setup(t);
  await service.initialize();
  await call('POST', '/location', { body: { name: 'Shelf' } });
  await call('POST', '/definition', { body: { name: 'Sugar' } });
  const minimum = { definition_id: 1, location_id: 1, batch_date: '2026-11-30' };
  for (const field of ['definition_id','location_id']) {
    await call('POST', '/instances', { body: { ...minimum, [field]: '' } }, 400);
  }
  await call('POST', '/instances', { body: { ...minimum, batch_date: '2026-02-30' } }, 400);
  await call('POST', '/instances', { body: { ...minimum, quantity: -1 } }, 400);
  await call('POST', '/instances', { body: minimum });
  await call('POST', '/instances', { body: { ...minimum, quantity: 0, lot: 'L-123' } });
  const [withoutQuantity, zero] = await call('GET', '/instances');
  assert.equal(withoutQuantity.quantity, null);
  assert.equal(withoutQuantity.batch_date, minimum.batch_date);
  assert.equal(zero.quantity, 0);
  assert.equal(zero.lot, 'L-123');
  assert.equal('container' in zero, false);
  assert.equal('status' in zero, false);
  const params = { id: zero.id, action: 'edit' };
  await call('POST', '/instances/:id/:action', { params, body: { ...minimum, batch_date: '', quantity: null, revision: zero.revision } });
  assert.equal((await call('GET', '/instances'))[1].quantity, null);
  assert.equal((await call('GET', '/instances'))[1].batch_date, '');
  const [created] = await call('GET', '/history/:id', { params: { id: withoutQuantity.id } });
  assert.equal(created.quantity, null);
});

test('room and item audits save all instances, treat blanks as correct and preserve snapshots', async t => {
  const { service, call } = await setup(t);
  await service.initialize();
  const post = (path, body, status = 200) => call('POST', path, { body }, status);
  await post('/location', { name: 'Kitchen' });
  await post('/location', { name: 'Warehouse' });
  await post('/definition', { name: 'Sugar' });
  await post('/definition', { name: 'Cocoa' });
  const base = { definition_id: 1, location_id: 1, batch_date: '2026-11-30' };
  await post('/instances', { ...base, quantity: 5 });
  await post('/instances', { ...base, definition_id: 2, notes: 'Keep sealed' });
  await post('/instances', { ...base, location_id: 2 });
  const [sugar, cocoa, warehouseSugar] = await call('GET', '/instances');
  const room = { scope: 'location', scope_id: 1 };
  const cocoaFinding = { id: cocoa.id, revision: cocoa.revision, finding: 'Seal broken' };
  await post('/audits', { ...room, entries: [cocoaFinding] }, 409);
  await post('/audits', { ...room, entries: [cocoaFinding, cocoaFinding] }, 400);
  const { id: roomAudit } = await post('/audits', { ...room, entries: [sugar, cocoaFinding] });
  const item = { scope: 'definition', scope_id: 1 };
  const { id: itemAudit } = await post('/audits', { ...item, entries: [sugar, { ...warehouseSugar, finding: '  ' }] });
  await post('/move', { location_id: 2, instances: [sugar] });
  await post('/audits', { ...room, entries: [sugar, cocoaFinding] }, 409);
  await post('/audits', { ...item, entries: [sugar, warehouseSugar] }, 409);
  const savedRoom = await call('GET', '/audits/:id', { params: { id: roomAudit } });
  assert.deepEqual([savedRoom.scope_name, savedRoom.instance_count, savedRoom.finding_count], ['Kitchen', 2, 1]);
  assert.deepEqual(savedRoom.findings.map(row => [row.item_name, row.location_name, row.finding]), [
    ['Sugar', 'Kitchen', null], ['Cocoa', 'Kitchen', 'Seal broken']
  ]);
  const savedItem = await call('GET', '/audits/:id', { params: { id: itemAudit } });
  assert.deepEqual([savedItem.scope_name, savedItem.instance_count, savedItem.finding_count], ['Sugar', 2, 0]);
  assert.deepEqual(savedItem.findings.map(row => [row.location_name, row.quantity, row.finding]), [
    ['Kitchen', 5, null], ['Warehouse', null, null]
  ]);
  assert.deepEqual((await call('GET', '/audits')).map(row => row.id), [itemAudit, roomAudit]);
});

test('creating inventory waits for a competing write and records one instance and movement', async t => {
  const { service, execute, url, call } = await setup(t);
  await execute('PRAGMA journal_mode = WAL');
  await service.initialize();
  await call('POST', '/location', { body: { name: 'Shelf' } });
  await call('POST', '/definition', { body: { name: 'Sugar' } });
  const competitor = createClient({ url });
  const lock = await competitor.transaction('write');
  const release = setTimeout(() => lock.close(), 140);
  try {
    await call('POST', '/instances', { body: { definition_id: 1, location_id: 1, batch_date: '2026-12-07' } });
    const instances = await call('GET', '/instances');
    assert.equal(instances.length, 1);
    const history = await call('GET', '/history/:id', { params: { id: instances[0].id } });
    assert.deepEqual(history.map(movement => movement.action), ['Created']);
  } finally {
    clearTimeout(release);
    lock.close();
    competitor.close();
  }
});

test('atomic multi-item entry allows blank fields, inline catalog additions, duplicate instances and idempotent retry',async t=>{
  const {service,call}=await setup(t);await service.initialize();
  const post=(path,body,expected=200)=>call('POST',path,{body},expected);
  await post('/location',{name:'Room'});await post('/definition',{name:'Existing'});
  const {randomUUID}=require('node:crypto');
  const body={request_id:randomUUID(),location_id:1,items:[{definition_id:1},{item_name:'New item',notes:'First batch'},{item_name:'new item',quantity:0,notes:'Second batch'}]};
  const first=await post('/instances/bulk',body);assert.equal(first.ids.length,3);
  assert.deepEqual(await post('/instances/bulk',body),first);
  await post('/instances/bulk',{...body,items:[{definition_id:1}]},409);
  const rows=await call('GET','/instances');assert.equal(rows.length,3);
  assert.equal(rows[0].batch_date,'');assert.equal(rows[0].quantity,null);assert.equal(rows[2].quantity,0);
  assert.equal(rows[1].definition_id,rows[2].definition_id);
  await post('/instances/bulk',{...body,request_id:randomUUID(),items:[{item_name:'Must roll back'},{definition_id:9999}]},400);
  assert.equal((await call('GET','/instances')).length,3);
  assert.equal((await call('GET','/catalog')).definitions.some(row=>row.name==='Must roll back'),false);
});
