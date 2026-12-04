import { runSystemDoctor } from './doctor.mjs';
import { getMcpHubSummary } from './mcp-hub.mjs';
import { probeMailHub } from './prober.mjs';
import { getCassStats, getToolkitStatus } from './toolkit.mjs';

export const PROBE_MIN_INTERVAL_MS = 15000;
const CASS_STATS_TTL_MS = 60000;

function createStaleProbe(fetch, { ttlMs, fallback, pending, onProbeChange }) {
  let value = null;
  let fetchedAt = 0;
  let inFlight = null;

  function refresh() {
    if (inFlight) return inFlight;
    inFlight = fetch().catch(() => fallback).then((next) => {
      const previousSignature = value ? JSON.stringify(value) : '';
      const nextSignature = next ? JSON.stringify(next) : '';
      value = next;
      fetchedAt = Date.now();
      if (previousSignature !== nextSignature) onProbeChange();
      return next;
    }).finally(() => { inFlight = null; });
    return inFlight;
  }

  const cached = () => value;
  const age = () => Date.now() - fetchedAt;
  async function read(force = false, { swr = false } = {}) {
    if (!force && value && age() < ttlMs) return value;
    const refreshPending = refresh();
    return !force && swr ? value || pending() : refreshPending;
  }

  return { read, refresh, cached, age };
}

export function createDashboardProbes(db, { dispatchDeps, isClosing }) {
  let cachedMcpSum = null;
  let cachedMcpSumAt = 0;
  let cachedToolkit = null;
  let cachedToolkitAt = 0;
  let cachedDoctor = null;
  let cachedDoctorAt = 0;
  let doctorInFlight = null;
  let probeEpoch = 1;
  const TOOLKIT_TTL_MS = 30000;
  const DOCTOR_TTL_MS = 15000;

  const getCachedToolkitStatus = (force = false) => {
    const now = Date.now();
    if (!force && cachedToolkit && (now - cachedToolkitAt) < TOOLKIT_TTL_MS) return cachedToolkit;
    cachedToolkit = getToolkitStatus();
    cachedToolkitAt = now;
    return cachedToolkit;
  };

  const onProbeChange = () => { probeEpoch += 1; };
  const mail = createStaleProbe(probeMailHub, {
    ttlMs: PROBE_MIN_INTERVAL_MS, fallback: { ok: false }, pending: () => ({ ok: false, pending: true }), onProbeChange,
  });
  const cass = createStaleProbe(getCassStats, {
    ttlMs: CASS_STATS_TTL_MS, fallback: null, pending: () => null, onProbeChange,
  });
  const getCachedMail = mail.read;
  const getCachedCass = cass.read;

  const getCachedMcpSummary = (force = false) => {
    const now = Date.now();
    if (!force && cachedMcpSum && (now - cachedMcpSumAt) < PROBE_MIN_INTERVAL_MS) return cachedMcpSum;
    cachedMcpSum = getMcpHubSummary(db, { clientSpecs: dispatchDeps.mcpClientSpecs });
    cachedMcpSumAt = now;
    return cachedMcpSum;
  };

  const refreshDoctorBackground = ({ force = false } = {}) => {
    if (isClosing() || !db || db.isOpen === false) return Promise.resolve(cachedDoctor || null);
    if (doctorInFlight && !force) return doctorInFlight;
    const p = runSystemDoctor(db, { force })
      .then((res) => {
        if (isClosing() || !res) return cachedDoctor || null;
        cachedDoctor = res;
        cachedDoctorAt = Date.now();
        return res;
      })
      .finally(() => { if (doctorInFlight === p) doctorInFlight = null; });
    doctorInFlight = p;
    return p;
  };

  const getCachedDoctor = async ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && cachedDoctor && (now - cachedDoctorAt) < DOCTOR_TTL_MS) return cachedDoctor;
    if (!force && cachedDoctor) {
      refreshDoctorBackground().catch(() => {});
      return cachedDoctor;
    }
    return refreshDoctorBackground({ force });
  };

  // Pre-warm slow external probes asynchronously off the HTTP request critical path
  if (process.env.NODE_ENV !== 'test') {
    mail.refresh().catch(() => {});
    cass.refresh().catch(() => {});
    refreshDoctorBackground().catch(() => {});
  }

  return { getCachedToolkitStatus, getCachedMail, getCachedCass, getCachedMcpSummary, getCachedDoctor, mail, getEpoch: () => probeEpoch };
}
