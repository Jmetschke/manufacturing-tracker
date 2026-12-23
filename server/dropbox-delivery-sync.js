const { randomUUID } = require('node:crypto');
const { DropboxError, createRefreshingClient } = require('./dropbox-client');

function configuration(location, env) {
  if (location !== 'IL') return null;
  const enabled = env.DROPBOX_DELIVERY_SYNC_ENABLED === 'true';
  const interval = Number(env.DROPBOX_DELIVERY_POLL_SECONDS || 300);
  const settling = Number(env.DROPBOX_DELIVERY_SETTLE_SECONDS || 30);
  const credentials = { key: env.DROPBOX_APP_KEY, secret: env.DROPBOX_APP_SECRET, refreshToken: env.DROPBOX_REFRESH_TOKEN };
  const fileId = env.DROPBOX_DELIVERY_FILE_ID;
  const namespace = env.DROPBOX_DELIVERY_TEAM_NAMESPACE;
  const configured = Object.values(credentials).every(Boolean) && /^id:[A-Za-z0-9_-]+$/.test(fileId || '') &&
    /^\d+$/.test(namespace || '') && Number.isInteger(interval) && interval >= 30 && interval <= 86400 &&
    Number.isInteger(settling) && settling >= 5 && settling <= 60;
  return { enabled, configured, credentials, fileId, namespace, intervalMs: configured ? interval * 1000 : 300000,
    settleMs: configured ? settling * 1000 : 30000 };
}

function create({ location, env = process.env, runSql, getSql, withTransaction, delivery, requireAdmin,
  client, clock = () => new Date(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const config = configuration(location, env);
  if (!config) return null;
  const available = config.enabled && config.configured;
  const api = client || (available ? createRefreshingClient(config.credentials) : null);
  const root = { '.tag': 'root', root: config.namespace };
  let inFlight = null, timer;
  const initial = { automatic: true, connection: 'not checked', nextCheck: null, lastChecked: null, lastSuccess: null,
    observedRevision: null, importedRevision: null, rejectedRevision: null, rejectionWarning: null, manualHoldRevision: null, manualAwaitBaseline: false,
    scheduleVersion: 0, lastSource: null, lastScheduleAt: null, counts: null, warning: null, lease: null };
  const stamp = () => clock().toISOString();
  const after = ms => new Date(+clock() + ms).toISOString();
  async function initialize() {
    await runSql('CREATE TABLE IF NOT EXISTS delivery_dropbox_sync (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL)');
    await runSql('INSERT OR IGNORE INTO delivery_dropbox_sync(id,payload) VALUES(1,?)', [JSON.stringify(initial)]);
  }
  async function read(tx) {
    const row = await getSql('SELECT payload FROM delivery_dropbox_sync WHERE id=1', [], tx);
    return { ...initial, ...JSON.parse(row.payload) };
  }
  async function save(state, tx) {
    await runSql('UPDATE delivery_dropbox_sync SET payload=? WHERE id=1', [JSON.stringify(state)], tx);
  }
  async function status() {
    const state = await read();
    const automatic = available && state.automatic;
    const busy = Boolean(state.lease && state.lease.until > stamp());
    return { environmentEnabled: config.enabled, configured: config.configured, automatic, busy,
      connection: !config.enabled ? 'Disabled by environment' : !config.configured ? 'Configuration incomplete' : state.connection,
      lastChecked: state.lastChecked, lastSuccess: state.lastSuccess, nextCheck: automatic ? state.nextCheck || stamp() : null,
      lastSource: state.lastSource, lastScheduleAt: state.lastScheduleAt, counts: state.counts, warning: state.warning,
      intervalSeconds: config.intervalMs / 1000 };
  }
  async function recordManual(tx, source) {
    const state = await read(tx);
    state.scheduleVersion++;
    state.lastSource = source;
    state.lastScheduleAt = stamp();
    state.manualHoldRevision = state.observedRevision;
    state.manualAwaitBaseline = !state.observedRevision;
    await save(state, tx);
  }
  async function toggle(automatic) {
    if (!available) throw Object.assign(new Error('Dropbox synchronization is disabled or unconfigured.'), { status: 409 });
    await withTransaction(async tx => {
      const state = await read(tx);
      state.automatic = automatic;
      if (automatic) state.nextCheck = stamp();
      await save(state, tx);
    });
    return status();
  }
  async function claim(force) {
    return withTransaction(async tx => {
      const state = await read(tx);
      const now = stamp();
      if ((!force && (!state.automatic || state.nextCheck > now)) || state.lease?.until > now) return null;
      state.lease = { id: randomUUID(), until: after(5 * 60000) };
      state.lastChecked = now;
      state.nextCheck = after(config.intervalMs);
      await save(state, tx);
      return { id: state.lease.id, version: state.scheduleVersion };
    });
  }
  // The revision marker, schedule replacement and lease release commit together.
  async function owned(claimed, operation) {
    return withTransaction(async tx => {
      const state = await read(tx);
      if (state.lease?.id !== claimed.id || state.lease.until <= stamp()) return null;
      const result = await operation(state, tx);
      await save(state, tx);
      return result;
    });
  }
  function release(state) { state.lease = null; }
  async function metadata() {
    const file = await api.rpc('get_metadata', { path: config.fileId }, root);
    if (file['.tag'] !== 'file' || file.id !== config.fileId || !file.rev) throw new Error('Invalid Dropbox file metadata.');
    return file;
  }
  async function check(force) {
    const claimed = await claim(force);
    if (!claimed) return status();
    let connected = false, parsingRevision = null;
    try {
      const first = await metadata();
      connected = true;
      const proceed = await owned(claimed, state => {
        state.connection = 'Connected';
        state.warning = null;
        if (state.scheduleVersion !== claimed.version || (!force && !state.automatic)) {
          release(state); return false;
        }
        state.observedRevision = first.rev;
        if (state.manualAwaitBaseline) {
          state.manualHoldRevision = first.rev;
          state.manualAwaitBaseline = false;
        }
        if (!force && first.rev === state.rejectedRevision && first.rev !== state.manualHoldRevision) {
          state.warning = state.rejectionWarning; release(state); return false;
        }
        if (first.rev === state.importedRevision || first.rev === state.manualHoldRevision) {
          if (state.lastSource?.startsWith('manual')) state.warning = 'Manual schedule preserved. Waiting for a new Dropbox revision.';
          release(state); return false;
        }
        return true;
      });
      if (!proceed) return status();
      await sleep(config.settleMs);
      const settled = await metadata();
      if (settled.rev !== first.rev) {
        await owned(claimed, state => {
          state.warning = 'Workbook is still being edited. The existing schedule was preserved.';
          release(state);
        });
        return status();
      }
      const bytes = await api.download(settled, root);
      const now = clock();
      parsingRevision = settled.rev;
      const parsed = await delivery.parseWorkbook(bytes, now);
      parsingRevision = null;
      const result = await owned(claimed, async (state, tx) => {
        if (state.scheduleVersion !== claimed.version || (!force && !state.automatic)) {
          state.warning = 'Schedule or synchronization settings changed during the check. Existing assignments were preserved.';
          release(state); return null;
        }
        const saved = await delivery.replace(parsed, tx, now);
        state.importedRevision = settled.rev;
        state.rejectedRevision = state.rejectionWarning = null;
        state.manualHoldRevision = null;
        state.lastSuccess = state.lastScheduleAt = stamp();
        state.lastSource = 'Dropbox';
        state.scheduleVersion++;
        state.counts = { cards: saved.importedCount, stops: parsed.assignments.reduce((sum, card) => sum + card.stops.length, 0),
          missingDriver: saved.missingDriver, conflictingDetails: saved.conflictingDetails };
        state.warning = [
          saved.missingDriver ? saved.missingDriver + ' stops skipped without a driver.' : '',
          saved.conflictingDetails ? 'Conflicting vans or departure times: first listed values used.' : ''
        ].filter(Boolean).join(' ') || null;
        release(state);
        return saved;
      });
      if (result) delivery.notifyAdded(result.added);
    } catch (error) {
      await owned(claimed, state => {
        state.connection = connected ? 'Connected' : 'Unavailable';
        state.warning = error.status === 400 ? error.message : error instanceof DropboxError ? error.message + ' Existing schedule preserved.' :
          'Dropbox download or validation could not be completed. Existing schedule preserved.';
        if (parsingRevision && error.status === 400 && !(error instanceof DropboxError)) {
          state.rejectedRevision = parsingRevision;
          state.rejectionWarning = state.warning;
        }
        release(state);
      });
    }
    return status();
  }
  async function sync(force = false) {
    if (!available) return status();
    if (inFlight) return inFlight;
    inFlight = check(force).finally(() => { inFlight = null; });
    return inFlight;
  }
  async function tick() {
    const state = await read();
    if (state.automatic && (!state.nextCheck || state.nextCheck <= stamp())) await sync();
  }
  function start() {
    if (!available || timer) return;
    const poll = () => tick().catch(() => console.warn('Dropbox delivery synchronization could not check its local state.'));
    poll();
    timer = setInterval(poll, 5000);
    timer.unref();
  }
  function register(app) {
    const route = (method, suffix, handler) => app[method]('/admin/delivery-dropbox' + suffix, async (req, res) => {
      if (!requireAdmin(req, res)) return;
      res.set('Cache-Control', 'no-store');
      try { res.json(await handler(req)); }
      catch (error) { res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not access Dropbox synchronization.' }); }
    });
    route('get', '', status);
    route('post', '/sync', () => sync(true));
    route('put', '/automatic', req => {
      if (typeof req.body?.enabled !== 'boolean') throw Object.assign(new Error('Choose enabled or paused.'), { status: 400 });
      return toggle(req.body.enabled);
    });
  }
  return { initialize, status, recordManual, toggle, sync, start, register };
}

module.exports = { configuration, create };
