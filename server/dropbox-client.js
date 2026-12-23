const { createHash } = require('node:crypto');
const SCOPES = ['files.metadata.read', 'files.content.read'];
const LIMIT = 14 * 1024 * 1024;

class DropboxError extends Error {
  constructor(operation, status, detail) {
    const safeTag = detail?.error?.['.tag'] || detail?.error_summary?.split('/')[0] || detail?.error;
    super(operation + ' failed (HTTP ' + status + (typeof safeTag === 'string' && /^[a-z_]+$/.test(safeTag) ? ', ' + safeTag : '') + ').');
    this.status = status;
    this.rootNamespace = detail?.error?.invalid_root?.root_namespace_id;
  }
}

async function tokenRequest(credentials, grant, fetcher = fetch) {
  const response = await fetcher('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: credentials.key, client_secret: credentials.secret, ...grant })
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new DropboxError('Dropbox authorization', response.status, data);
  if (!data?.access_token) throw new Error('Dropbox did not issue an access token.');
  if (data.scope) {
    const granted = new Set(data.scope.trim().split(/\s+/));
    if (SCOPES.some(scope => !granted.has(scope)) || [...granted].some(scope => !SCOPES.includes(scope))) {
      throw new Error('The returned authorization does not match the two requested read-only scopes.');
    }
  }
  return data;
}

function createClient(accessToken, fetcher = fetch) {
  async function rpc(endpoint, args, root) {
    const response = await fetcher('https://api.dropboxapi.com/2/files/' + endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json',
        ...(root ? { 'Dropbox-API-Path-Root': JSON.stringify(root) } : {}) },
      body: JSON.stringify(args)
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new DropboxError(endpoint, response.status, data);
    if (!data) throw new Error('Dropbox returned an invalid metadata response.');
    return data;
  }
  async function teamRoot() {
    // Root mode returns the correct namespace in a documented invalid_root response.
    // This avoids requesting account_info.read merely to discover the team root.
    try {
      await rpc('list_folder', { path: '', limit: 1 }, { '.tag': 'root', root: '0' });
      return { '.tag': 'root', root: '0' };
    } catch (error) {
      if (error.status !== 422 || !/^\d+$/.test(error.rootNamespace || '')) throw error;
      return { '.tag': 'root', root: error.rootNamespace };
    }
  }
  async function list(folder, root) {
    let page = await rpc('list_folder', { path: folder, recursive: false, limit: 200 }, root);
    const entries = [...page.entries];
    while (page.has_more) {
      page = await rpc('list_folder/continue', { cursor: page.cursor }, root);
      entries.push(...page.entries);
    }
    return entries;
  }
  async function download(metadata, root) {
    if (metadata['.tag'] !== 'file' || !metadata.id || !metadata.rev || !/\.xlsx$/i.test(metadata.name || '')) {
      throw new Error('Select an Excel .xlsx file with a permanent Dropbox ID and revision.');
    }
    if (!Number.isSafeInteger(metadata.size) || metadata.size < 1 || metadata.size > LIMIT) {
      throw new Error('Workbook exceeds the existing 14 MiB delivery import limit or is empty.');
    }
    const response = await fetcher('https://content.dropboxapi.com/2/files/download', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: { Authorization: 'Bearer ' + accessToken, 'Dropbox-API-Arg': JSON.stringify({ path: metadata.id }),
        ...(root ? { 'Dropbox-API-Path-Root': JSON.stringify(root) } : {}) }
    });
    if (!response.ok) throw new DropboxError('Workbook download', response.status, await response.json().catch(() => null));
    const received = JSON.parse(response.headers.get('Dropbox-API-Result') || '{}');
    if (received.id !== metadata.id || received.rev !== metadata.rev || received.size !== metadata.size) {
      await response.body?.cancel();
      throw new Error('The workbook changed during validation. Select it again to validate the current revision.');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > LIMIT) throw new Error('Downloaded workbook exceeds the import limit.');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== metadata.size ||
        (metadata.content_hash && dropboxContentHash(bytes) !== metadata.content_hash) ||
        (received.content_hash && dropboxContentHash(bytes) !== received.content_hash)) {
      throw new Error('Downloaded workbook content does not match the selected revision.');
    }
    return bytes;
  }
  return { rpc, teamRoot, list, download };
}

function dropboxContentHash(bytes) {
  const result = createHash('sha256');
  const blockSize = 4 * 1024 * 1024;
  for (let offset = 0; offset < bytes.length; offset += blockSize) {
    result.update(createHash('sha256').update(bytes.subarray(offset, offset + blockSize)).digest());
  }
  return result.digest('hex');
}


// Cache short-lived tokens in memory. Retry an expired token once, including downloads.
function createRefreshingClient(credentials, { fetcher = fetch, clock = Date.now } = {}) {
  let cached, refresh;
  async function getClient() {
    if (cached && cached.expiresAt > clock() + 60000) return cached.client;
    if (!refresh) refresh = tokenRequest(credentials, { grant_type: 'refresh_token', refresh_token: credentials.refreshToken }, fetcher)
      .then(data => cached = { client: createClient(data.access_token, fetcher), expiresAt: clock() + (Number(data.expires_in) || 3600) * 1000 })
      .finally(() => { refresh = null; });
    return (await refresh).client;
  }
  async function invoke(method, args) {
    const client = await getClient();
    try { return await client[method](...args); }
    catch (error) {
      if (error.status !== 401) throw error;
      if (cached?.client === client) cached = null;
      return (await getClient())[method](...args);
    }
  }
  return { rpc: (...args) => invoke('rpc', args), download: (...args) => invoke('download', args) };
}
module.exports = { SCOPES, LIMIT, DropboxError, tokenRequest, createClient, dropboxContentHash, createRefreshingClient };
