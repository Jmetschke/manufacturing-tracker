const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createClient } = require('@libsql/client');

test('bulk inventory searches real instances and applies transactional moves and edits', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bulk-inventory-'));
  const client = createClient({ url: 'file:' + join(directory, 'inventory.db') });
  t.after(async () => {
    client.close();
    await rm(directory, { recursive: true, force: true });
  });
  const execute = (sql, args = [], tx = client) => tx.execute({ sql, args });
  await execute('CREATE TABLE standard_items (id INTEGER PRIMARY KEY, name TEXT, name_key TEXT UNIQUE)');
  const service = require('../server/bulk-inventory')({
    runSql: execute,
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
  await service.initialize();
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
  await post('/definition', { name: 'Cane Sugar', category: 'Ingredients', description: 'Granulated', sku: 'CS-08', supplier: 'Sweet Co' });
  await post('/definition', { name: 'Sugar Packaging', archived: true });
  const catalog = await call('GET', '/catalog');
  assert.deepEqual(catalog.locations.map(l => l.id), [2, 1, 3]);
  assert.equal(catalog.locations[2].name, 'Supplies Cabinet');
  assert.deepEqual(catalog.definitions.map(d => [d.name, d.archived]), [['Cane Sugar', 0], ['Sugar Packaging', 1]]);
  const base = { definition_id: 1, location_id: 1, quantity: 5, unit: 'lb', lot: 'Lot-X', expiration: '2027-06-01' };
  await post('/instances', { ...base, notes: 'Keep upright' });
  await post('/instances', { ...base, notes: 'Open container', quantity: 2 });
  await post('/instances', { ...base, location_id: 2, unit: 'kg', quantity: 3, container: 'Drum-01' });
  for (const keyword of ['sUGa', 'Lot-X', 'ingredients', 'granulated', 'cs-08', 'Sweet Co']) {
    assert.equal((await search({ keyword })).length, 3);
  }
  const matches = await search({ definition: '1' });
  assert.deepEqual(matches.map(i => i.room_name), ['Warehouse', 'Kitchen', 'Kitchen']);
  assert.deepEqual(matches.slice(1).map(i => i.notes), ['Keep upright', 'Open container']);
  for (const keyword of ['upright', 'Drum-01', 'Warehouse', 'W-2', 'Rack']) {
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

  await action(moved[0], 'split', { quantity: 1, location_id: 1, container: 'Bag-01' });
  const [split] = await search({ keyword: 'Bag-01' });
  assert.equal(split.location_id, 1);
  assert.equal(split.quantity, 1);
  assert.equal(split.notes, 'New note');
  await action(split, 'duplicate', {});
  assert.equal((await search({ keyword: 'Bag-01' })).length, 2);
  await action(split, 'archive', {});
  assert.equal((await search({ keyword: 'Bag-01' })).length, 1);
  assert.equal((await search({ keyword: 'Bag-01', archived: 'archived' })).length, 1);
});
