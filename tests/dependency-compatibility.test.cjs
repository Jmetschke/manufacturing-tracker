const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { gzipSync } = require('node:zlib');
const express = require('express');
const { zipSync, strToU8 } = require('fflate');
const readWorkbook = require('read-excel-file/node');

test('HTTP parsers accept supported inputs and enforce the byte limit', async t => {
  const app = express();
  app.use(express.json({ limit: '1kb' }));
  app.use(express.urlencoded({ extended: true, limit: '1kb' }));
  app.post('/parse', (req, res) => res.json({ body: req.body, query: req.query }));
  app.post('/raw', express.raw({ type: 'application/pdf', limit: '1kb' }), (req, res) => {
    res.json({ length: req.body.length });
  });
  app.use((error, req, res, next) => res.sendStatus(error.status || 500));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body, headers) => fetch(base + path, { method: 'POST', body, headers });
  const compressed = { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' };
  const json = await post('/parse?filter%5Bstatus%5D=open', gzipSync('{"active":true}'), compressed);
  assert.deepEqual(await json.json(), { body: { active: true }, query: { filter: { status: 'open' } } });
  const form = await post('/parse', 'filter%5Bstatus%5D=open&tag%5B%5D=a&tag%5B%5D=b', {
    'Content-Type': 'application/x-www-form-urlencoded'
  });
  assert.deepEqual((await form.json()).body, { filter: { status: 'open' }, tag: ['a', 'b'] });
  const large = await post('/parse', gzipSync(JSON.stringify({ value: 'a'.repeat(1500) })), compressed);
  assert.equal(large.status, 413);
  await large.text();
  const pdf = Buffer.from('%PDF-1.4');
  const raw = await post('/raw', pdf, { 'Content-Type': 'application/pdf' });
  assert.deepEqual(await raw.json(), { length: pdf.length });
});

test('ZIP and XML dependencies continue to read normal workbooks and reject invalid files', async () => {
  const sheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const officeNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const entries = {
    'xl/workbook.xml': `<workbook xmlns="${sheetNs}" xmlns:r="${officeNs}"><sheets><sheet name="Fixture" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageNs}"><Relationship Id="rId1" Type="${officeNs}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${sheetNs}"><dimension ref="A1:B2"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Product</t></is></c><c r="B1" t="inlineStr"><is><t>Quantity</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Fixture &amp; Co.</t></is></c><c r="B2"><v>12</v></c></row></sheetData></worksheet>`
  };
  const workbook = Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name, xml]) => [name, strToU8(xml)]))));
  assert.deepEqual(await readWorkbook(workbook), [['Product', 'Quantity'], ['Fixture & Co.', 12]]);
  await assert.rejects(readWorkbook(Buffer.from('not an XLSX document')));
});

test('libSQL can query over WebSocket and reconnect after the peer closes', async t => {
  const { createClient } = require('@libsql/client');
  const { WebSocketServer } = require('ws');
  const peer = new WebSocketServer({
    host: '127.0.0.1', port: 0,
    handleProtocols: protocols => protocols.has('hrana3') ? 'hrana3' : 'hrana2'
  });
  await once(peer, 'listening');
  const client = createClient({ url: 'ws://127.0.0.1:' + peer.address().port });
  t.after(async () => {
    client.close();
    for (const socket of peer.clients) socket.terminate();
    await new Promise(resolve => peer.close(resolve));
  });
  let connectionCount = 0;
  let activeSocket;
  peer.on('connection', socket => {
    connectionCount++;
    activeSocket = socket;
    socket.on('message', buffer => {
      const message = JSON.parse(buffer.toString());
      if (message.type === 'hello') {
        socket.send(JSON.stringify({ type: 'hello_ok' }));
        return;
      }
      const response = { type: message.request.type };
      if (response.type === 'execute') {
        response.result = {
          cols: [{ name: 'fixture' }],
          rows: [[{ type: 'integer', value: '7' }]],
          affected_row_count: 0
        };
      }
      socket.send(JSON.stringify({ type: 'response_ok', request_id: message.request_id, response }));
    });
  });
  assert.equal((await client.execute('SELECT 7 AS fixture')).rows[0].fixture, 7);
  const disconnected = once(activeSocket, 'close');
  activeSocket.close(1012);
  await disconnected;
  await client.reconnect();
  assert.equal((await client.execute('SELECT 7 AS fixture')).rows[0].fixture, 7);
  assert.equal(connectionCount, 2);
});

test('notification clients preserve plain-text mail and encoded SMS requests against mocks', async t => {
  const nodemailer = require('nodemailer');
  const twilio = require('twilio');
  const mail = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const message = await mail.sendMail({
    from: 'fixture@example.test', to: 'recipient@example.test', subject: 'Fixture', text: 'Fixture update'
  });
  assert.match(message.message.toString(), /Fixture update/);

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  let received;
  app.post('/messages', (req, res) => {
    received = req.body;
    res.status(201).json({ sid: 'fixture-sid' });
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const client = new twilio.RequestClient();
  const result = await client.request({
    method: 'POST', uri: 'http://127.0.0.1:' + server.address().port + '/messages',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    data: { Body: 'Fixture + context', To: '+15550100001' }
  });
  assert.equal(result.statusCode, 201);
  assert.deepEqual({ ...received }, { Body: 'Fixture + context', To: '+15550100001' });
});
