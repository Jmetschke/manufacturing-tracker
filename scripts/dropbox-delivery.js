// Local Illinois-only authorization and dry-run delivery workbook validation.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const readline = require('node:readline');
const { Writable } = require('node:stream');
const readWorkbook = require('read-excel-file/node');
const { SHEET, parseDeliveryAssignments } = require('../server/delivery-assignments');

const { SCOPES, DropboxError, tokenRequest, createClient, dropboxContentHash } = require('../server/dropbox-client');
const privateDir = path.join(os.homedir(), 'Library', 'Application Support', 'ManufacturingTracker', 'Dropbox');
const credentialPath = path.join(privateDir, 'illinois-credentials.json');
const reportPath = path.join(privateDir, 'illinois-validation.json');

function validAppKey(key) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) return false;
  // Reject accidentally pasted repetitions of the entire credential.
  for (let length = 8; length <= key.length / 2; length++) {
    if (key.length % length === 0 && key.slice(0, length).repeat(key.length / length) === key) return false;
  }
  return true;
}

function authorizationUrl(key) {
  if (!validAppKey(key)) throw new Error('Invalid app key format or repeated paste.');
  const url = new URL('https://www.dropbox.com/oauth2/authorize');
  url.search = new URLSearchParams({
    client_id: key, response_type: 'code', token_access_type: 'offline', scope: SCOPES.join(' ')
  }).toString();
  return url;
}

async function validateWorkbook(bytes, now = new Date()) {
  const rows = await readWorkbook(bytes, { sheet: SHEET });
  const parsed = parseDeliveryAssignments(rows, now);
  return {
    worksheet: SHEET, rows: rows.length, today: parsed.today, assignments: parsed.assignments.length,
    deliveryStops: parsed.assignments.reduce((sum, card) => sum + card.stops.length, 0),
    firstDate: parsed.assignments[0]?.date || null, lastDate: parsed.assignments.at(-1)?.date || null,
    missingDriver: parsed.missingDriver, conflictingDetails: parsed.conflictingDetails,
    eligibleForImport: parsed.assignments.length > 0
  };
}

function privateStorage() {
  if (process.platform !== 'darwin') throw new Error('Use this local authorization utility on the approved Mac.');
  const encryption = spawnSync('/usr/bin/fdesetup', ['status'], { encoding: 'utf8' });
  if (encryption.status !== 0 || !encryption.stdout.includes('FileVault is On.')) {
    throw new Error('Could not verify FileVault protection for the local credential store.');
  }
  fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(privateDir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) || fs.realpathSync(privateDir) !== privateDir) {
    throw new Error('The local credential directory is not private.');
  }
}

function readCredentials() {
  const stat = fs.lstatSync(credentialPath);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('The credential file is not private.');
  }
  return JSON.parse(fs.readFileSync(credentialPath, 'utf8'));
}

function createPrompt() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run interactively in your Mac Terminal.');
  let hidden = false;
  let label = '';
  const output = new Writable({ write(chunk, encoding, callback) {
    if (!hidden) process.stdout.write(chunk);
    callback();
  }});
  const terminal = readline.createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  // Readline owns the input buffer. This listener displays only its length;
  // it never appends the pasted characters a second time.
  function showLength() {
    if (hidden) process.stdout.write('\r\x1b[2K' + label + '[' + terminal.line.length + ' characters entered]');
  }
  process.stdin.on('keypress', showLength);
  terminal.on('close', () => process.stdin.removeListener('keypress', showLength));
  terminal.on('SIGINT', () => { terminal.close(); process.exit(130); });
  return {
    ask(question, secret = false) {
      hidden = secret;
      label = question;
      process.stdout.write(question);
      if (secret) showLength();
      return new Promise(resolve => terminal.question('', value => {
        if (secret) process.stdout.write('\r\x1b[2K' + question + '[' + value.trim().length + ' characters entered]\n');
        hidden = false;
        label = '';
        resolve(value.trim());
      }));
    },
    close: () => terminal.close()
  };
}

async function authorize(prompt) {
  if (fs.existsSync(credentialPath)) throw new Error('Illinois credentials already exist. Use validate to test the saved authorization.');
  let key;
  do {
    key = await prompt.ask('Dropbox app key (hidden; paste once): ', true);
    if (!validAppKey(key)) console.log('Invalid app key format or repeated paste. Copy the key once from EO Main App and try again.');
  } while (!validAppKey(key));
  const secret = await prompt.ask('Dropbox app secret (hidden): ', true);
  if (!key || !secret) throw new Error('App key and secret are required.');
  const opened = spawnSync('/usr/bin/open', [authorizationUrl(key).href], { stdio: 'ignore' });
  if (opened.status !== 0) throw new Error('Could not open the Dropbox authorization page.');
  console.log('In the browser, sign in to the authorized company Dropbox account and approve the two read-only scopes.');
  const code = await prompt.ask('Paste the authorization code shown by Dropbox (hidden): ', true);
  if (!code) throw new Error('An authorization code is required.');
  const tokens = await tokenRequest({ key, secret }, { grant_type: 'authorization_code', code });
  if (!tokens.refresh_token) throw new Error('Dropbox did not issue the required offline refresh token.');
  const credentials = { location: 'IL', key, secret, refreshToken: tokens.refresh_token };
  await tokenRequest(credentials, { grant_type: 'refresh_token', refresh_token: credentials.refreshToken });
  fs.writeFileSync(credentialPath, JSON.stringify(credentials), { flag: 'wx', mode: 0o600 });
  console.log('Authorization and offline refresh verified. Credentials saved privately on this Mac.');
}

async function inspect(prompt, command) {
  const credentials = readCredentials();
  if (credentials.location !== 'IL') throw new Error('The authorization must belong to Illinois.');
  const tokens = await tokenRequest(credentials, { grant_type: 'refresh_token', refresh_token: credentials.refreshToken });
  const client = createClient(tokens.access_token);
  let root;
  const scope = await prompt.ask('Dropbox root: [H]ome, [T]eam space, or [N]amespace ID (default T): ');
  if (!scope || /^t$/i.test(scope)) root = await client.teamRoot();
  else if (/^n$/i.test(scope)) {
    const namespace = await prompt.ask('Authorized folder namespace ID: ');
    if (!/^\d+$/.test(namespace)) throw new Error('Enter a numeric namespace ID.');
    root = { '.tag': 'namespace_id', namespace_id: namespace };
  } else if (!/^h$/i.test(scope)) throw new Error('Choose H, T or N.');
  if (command === 'browse') {
    const folder = await prompt.ask('Dropbox folder path (blank for selected root): ');
    const entries = await client.list(folder === '/' ? '' : folder, root);
    for (const entry of entries.filter(e => e['.tag'] === 'folder' || /\.xlsx$/i.test(e.name || ''))) {
      console.log(entry['.tag'] === 'folder' ? 'Folder: ' + entry.path_display : 'Workbook: ' + entry.path_display);
    }
    console.log('Browse complete. Run validate with the exact workbook path.');
    return;
  }
  const target = await prompt.ask('Delivery workbook Dropbox path or permanent file ID: ');
  if (!target.startsWith('/') && !target.startsWith('id:')) throw new Error('Enter the exact Dropbox file path starting with /, or its id: value.');
  const metadata = await client.rpc('get_metadata', { path: target }, root);
  const bytes = await client.download(metadata, root);
  const result = await validateWorkbook(bytes);
  const report = { location: 'IL', verifiedAt: new Date().toISOString(), root: root || { '.tag': 'home' },
    file: { id: metadata.id, name: metadata.name, rev: metadata.rev, path: metadata.path_display,
      size: metadata.size, contentHash: metadata.content_hash, modified: metadata.server_modified }, validation: result };
  // Store only the selected file's metadata and aggregate parser results, never rows or tokens.
  const temp = reportPath + '.' + process.pid;
  fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  fs.renameSync(temp, reportPath);
  console.log(JSON.stringify(report, null, 2));
  if (!result.eligibleForImport) console.log('Workbook structure passed, but the current/future delivery import would be rejected as empty.');
  else console.log('Read-only delivery parser validation passed. No assignments were imported.');
}

async function main() {
  const command = process.argv[2];
  if (!['authorize', 'browse', 'validate'].includes(command)) throw new Error('Usage: node scripts/dropbox-delivery.js authorize|browse|validate');
  if (process.env.APP_LOCATION && process.env.APP_LOCATION !== 'IL' || process.env.RENDER || process.env.NODE_ENV === 'production') {
    throw new Error('This utility is for local Illinois authorization only.');
  }
  process.umask(0o077);
  privateStorage();
  const prompt = createPrompt();
  try {
    if (command === 'authorize') await authorize(prompt);
    else await inspect(prompt, command);
  } finally { prompt.close(); }
}

if (require.main === module) main().catch(error => {
  // Raw provider, network and workbook errors may contain private content.
  console.error(error instanceof DropboxError ? error.message :
    error.code === 'ENOENT' ? 'Required local file is missing. Complete authorization first.' :
      error.message && /^(Use this |Usage: |Could not verify FileVault|The local credential|Run interactively|Illinois credentials already|The credential file|App key and secret|Could not open|An authorization code|Dropbox did not issue|The returned authorization|The authorization must|Enter a numeric|Choose H|Enter the exact|Select an Excel|Workbook exceeds|The workbook changed|Downloaded workbook|This utility|Invalid app key format|Missing delivery headers:|Ambiguous delivery headers:|Multiple delivery header rows)/.test(error.message)
        ? error.message : 'Dropbox connectivity or workbook validation failed. Check the selected file and permissions.');
  process.exitCode = 1;
});

module.exports = { validAppKey, createPrompt, authorizationUrl, tokenRequest, createClient, dropboxContentHash, validateWorkbook };
