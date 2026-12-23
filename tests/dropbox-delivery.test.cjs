const { test } = require('node:test');
const assert = require('node:assert/strict');
const { zipSync, strToU8 } = require('fflate');
const { validAppKey, authorizationUrl, tokenRequest, createClient, dropboxContentHash, validateWorkbook } = require('../scripts/dropbox-delivery');

test('authorization requests only the two read scopes and offline access without a redirect', () => {
  const url = authorizationUrl('test-key');
  assert.equal(url.origin, 'https://www.dropbox.com');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('token_access_type'), 'offline');
  assert.equal(url.searchParams.get('scope'), 'files.metadata.read files.content.read');
  assert.equal(url.searchParams.has('redirect_uri'), false);
});

test('app key validation rejects repeated pasted credentials, whitespace and empty keys', () => {
  const key = 'Abc123XYZdef456';
  assert.equal(validAppKey(key), true);
  assert.equal(validAppKey(key.repeat(4)), false);
  assert.equal(validAppKey(key.repeat(2)), false);
  assert.equal(validAppKey(''), false);
  assert.equal(validAppKey('abc 123 xyz'), false);
  assert.throws(() => authorizationUrl(key.repeat(4)), /repeated paste/);
});

test('refresh requests are server-side and do not accept additional permissions', async () => {
  const credentials = { key: 'test-app', secret: 'test-secret' };
  const grant = { grant_type: 'refresh_token', refresh_token: 'synthetic-refresh' };
  const response = await tokenRequest(credentials, grant, async (url, options) => {
    assert.equal(url, 'https://api.dropboxapi.com/oauth2/token');
    assert.equal(options.body.get('refresh_token'), grant.refresh_token);
    assert.equal(options.body.get('client_secret'), credentials.secret);
    return Response.json({ access_token: 'synthetic-access', scope: 'files.content.read files.metadata.read' });
  });
  assert.equal(response.access_token, 'synthetic-access');
  await assert.rejects(tokenRequest(credentials, grant, async () => Response.json({
    access_token: 'synthetic-access', scope: 'files.content.read files.metadata.read files.content.write'
  })), /two requested read-only scopes/);
});

test('team root discovery uses the documented files endpoint response without additional scopes', async () => {
  const client = createClient('synthetic', async (url, options) => {
    assert.equal(url, 'https://api.dropboxapi.com/2/files/list_folder');
    assert.deepEqual(JSON.parse(options.headers['Dropbox-API-Path-Root']), { '.tag': 'root', root: '0' });
    return Response.json({ error: { '.tag': 'invalid_root', invalid_root: { root_namespace_id: '1234' } } }, { status: 422 });
  });
  assert.deepEqual(await client.teamRoot(), { '.tag': 'root', root: '1234' });
});

test('downloads by permanent file identity, validates revision and content, rejects a changed revision', async () => {
  const bytes = Buffer.from('synthetic workbook bytes');
  const metadata = { '.tag': 'file', id: 'id:synthetic', name: 'Delivery.xlsx', rev: 'one',
    size: bytes.length, content_hash: dropboxContentHash(bytes) };
  const root = { '.tag': 'root', root: '1234' };
  let changed = false;
  const client = createClient('synthetic', async (url, options) => {
    assert.equal(url, 'https://content.dropboxapi.com/2/files/download');
    assert.deepEqual(JSON.parse(options.headers['Dropbox-API-Arg']), { path: metadata.id });
    assert.deepEqual(JSON.parse(options.headers['Dropbox-API-Path-Root']), root);
    return new Response(bytes, { headers: { 'Dropbox-API-Result': JSON.stringify({ ...metadata, rev: changed ? 'two' : 'one' }) } });
  });
  assert.deepEqual(await client.download(metadata, root), bytes);
  changed = true;
  await assert.rejects(client.download(metadata, root), /changed during validation/);
});

function workbook(rows) {
  const xmlRows = rows.map((row, i) => '<row r="' + (i+1) + '">' + row.map((value, j) =>
    '<c r="' + String.fromCharCode(65+j) + (i+1) + '" t="inlineStr"><is><t>' + value + '</t></is></c>').join('') + '</row>').join('');
  const files = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="ORDERS TO DELIVER" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + xmlRows + '</sheetData></worksheet>'
  };
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))));
}

test('a real synthetic workbook uses the same header parser and reports eligible and empty schedules without importing', async () => {
  const rows = [['Workbook title'], ['STORE','MISSING UNITS','DRIVERS','DELIVERY DATE','VAN','PICK-UP TIME','DELIVERY TIME'],
    ['Synthetic store','1','Synthetic driver','2026-12-23','Van','8AM','10AM']];
  const bytes = workbook(rows);
  const result = await validateWorkbook(bytes, new Date('2026-12-23T15:00:00Z'));
  assert.equal(result.assignments, 1);
  assert.equal(result.deliveryStops, 1);
  assert.equal(result.eligibleForImport, true);
  assert.equal((await validateWorkbook(bytes, new Date('2026-12-24T15:00:00Z'))).eligibleForImport, false);
  await assert.rejects(validateWorkbook(workbook([['STORE','DRIVERS']]), new Date('2026-12-23')), /Missing delivery headers/);
});
