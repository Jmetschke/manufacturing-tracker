// Phase 1: shared rate vocabulary and a pure resolution contract.
// The caller supplies the effective local rate under its existing consumer policy.
const SOURCE = Object.freeze({
  historical: 'local_historical_task',
  completed: 'local_completed_batch',
  manual: 'local_manual',
  mapped: 'mapped_historical_estimate',
  imported: 'imported_ghost',
  remoteManual: 'remote_manual_fallback',
  remoteMeasured: 'remote_measured_fallback',
  acceptedRemote: 'accepted_remote_replacement'
});
const locations = new Set(['IL', 'NY']);
const localSources = new Set([SOURCE.historical, SOURCE.completed, SOURCE.manual, SOURCE.mapped, SOURCE.imported]);
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const label = value => typeof value === 'string' && value.trim().length > 0 && value === value.trim();
const sharedKey = value => label(value) && !/^\d+$/.test(value);
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;

function rateIdentity(input) {
  if (!input || !sharedKey(input.productKey) || !(input.taskKey === null || sharedKey(input.taskKey)) ||
      !label(input.processScope) || !['per-unit', 'per-batch', 'per-occurrence'].includes(input.basis) || !label(input.unit)) return null;
  const size = input.batchSize;
  if (size != null && (!positive(size.quantity) || !label(size.unit))) return null;
  if (input.basis === 'per-batch' && !size) return null;
  if (input.basis === 'per-occurrence' && (input.unit !== 'occurrence' || !input.taskKey)) return null;
  return { productKey: input.productKey, taskKey: input.taskKey, processScope: input.processScope,
    basis: input.basis, unit: input.unit, batchSize: size ? { quantity: size.quantity, unit: size.unit } : null };
}

function compatibleRates(left, right) {
  const a = rateIdentity(left), b = rateIdentity(right);
  return Boolean(a && b && JSON.stringify(a) === JSON.stringify(b));
}

function rateState(rate) {
  if (!rate || rate.state === 'missing') return 'missing';
  if (rate.state === 'excluded') return 'excluded';
  if (rate.state === 'zero') return rate.value === 0 ? 'zero' : 'invalid';
  if (rate.state != null && rate.state !== 'available') return 'invalid';
  if (rate.state === 'invalid' || !positive(rate.value) || !Object.values(SOURCE).includes(rate.source)) return 'invalid';
  return 'available';
}

function measuredEvidence(rate) {
  const sample = rate?.sample;
  const denominator = rate?.identity?.basis === 'per-batch' ? sample?.batchCount : sample?.quantity;
  return rate?.source === SOURCE.completed && ['per-unit','per-batch'].includes(rate.identity?.basis) &&
    sample && Number.isSafeInteger(sample.batchCount) &&
    sample.batchCount > 0 && positive(sample.quantity) && positive(sample.personSeconds) &&
    positive(denominator) && rate.value === sample.personSeconds / denominator &&
    date(sample.first) && date(sample.last) && sample.first <= sample.last &&
    label(rate.evidenceRevision) && Number.isFinite(Date.parse(rate.calculatedAt));
}

// Existing approval sources are preserved explicitly; imported data is not
// promoted to completed-batch evidence merely because an administrator approved it.
function rateFromApproval(approval, identity, location) {
  if (!approval) return { state: 'missing' };
  const source = { manual: SOURCE.manual, mapped:SOURCE.mapped, exact: SOURCE.historical, family: SOURCE.historical,
    'task-wide': SOURCE.historical, imported: SOURCE.imported }[approval.source];
  const compatible = identity?.basis === 'per-unit'
    ? approval.mode === 'seconds-per-unit' && approval.basis === identity.unit
    : identity?.basis === 'per-batch' ? ['fixed-batch','manual'].includes(approval.mode)
      : identity?.basis === 'per-occurrence' && approval.mode === 'fixed-occurrence';
  return { source, origin: location, identity, value: approval.seconds,
    state: source && compatible && positive(approval.seconds) ? 'available' : 'invalid',
    approvedAt: approval.approvedAt, originalSource: approval.source,
    ...(source===SOURCE.mapped?{evidenceRevision:approval.evidenceRevision,components:approval.components}:{}),
    sample: approval.sample ? { ...approval.sample, personSeconds: approval.sample.seconds ?? null } : null };
}

function eligibleOrigin(rate, location, identity) {
  if (!rate || rateState(rate) !== 'available' || rate.origin !== location ||
      !compatibleRates(rate.identity, identity)) return false;
  // Imported references and all previously borrowed or accepted values are
  // deliberately excluded from exchange as locally originated evidence.
  return rate.source === SOURCE.manual || measuredEvidence(rate) ||
    (rate.source === SOURCE.historical && identity.taskKey !== null && identity.basis === 'per-unit' &&
      positive(rate.sample?.personSeconds) && positive(rate.sample?.quantity) &&
      rate.value === rate.sample.personSeconds/rate.sample.quantity);
}

function resolveRate({ location, identity, local = null, remote = null, confirmedMatch = false }) {
  if (!locations.has(location) || !rateIdentity(identity)) throw new Error('A location and compatible rate identity are required.');
  const suppliedState = rateState(local);
  const pinned = local?.source === SOURCE.acceptedRemote && local.origin !== location && locations.has(local.origin) &&
    local.originSource === SOURCE.completed && compatibleRates(local.identity, identity) &&
    measuredEvidence({ ...local, source: SOURCE.completed }) && label(local.approval?.decisionId) &&
    Number.isFinite(Date.parse(local.approval?.approvedAt)) && local.approval.evidenceRevision === local.evidenceRevision;
  const localValid = localSources.has(local?.source) && local.origin === location &&
    compatibleRates(local.identity, identity) && (local.source !== SOURCE.completed || measuredEvidence(local));
  const localState = suppliedState === 'available' && !localValid && !pinned ? 'invalid' : suppliedState;
  const peer = location === 'IL' ? 'NY' : 'IL';
  const eligible = confirmedMatch === true && eligibleOrigin(remote, peer, identity);
  const proposal = localState === 'available' && (local.source === SOURCE.manual || local.source===SOURCE.mapped || pinned) &&
    eligible && measuredEvidence(remote) && (!pinned || local.evidenceRevision !== remote.evidenceRevision)
    ? { current: { ...local }, proposed: { ...remote }, evidenceRevision: remote.evidenceRevision } : null;

  if (['available', 'excluded', 'zero'].includes(localState)) return { state: localState, localState, rate: local, proposal };
  // An invalid intentional manual configuration is retained for review. Invalid
  // observational data may fall back, with the original state still visible.
  if (eligible && !(localState === 'invalid' && (local?.source === SOURCE.manual || local?.source===SOURCE.mapped || local?.source === SOURCE.acceptedRemote))) {
    return { state: 'available', localState, rate: { ...remote, originSource: remote.source,
      source: remote.source === SOURCE.manual ? SOURCE.remoteManual : SOURCE.remoteMeasured }, proposal: null };
  }
  return { state: localState, localState, rate: null, proposal: null };
}

module.exports = { SOURCE, rateIdentity, compatibleRates, rateState, rateFromApproval, eligibleOrigin, measuredEvidence, resolveRate };
