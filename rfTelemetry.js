'use strict';
// Pure helpers for run RF telemetry (simulated/measured) and checkpoints. No DB access here.

const SOURCES = ['simulated', 'measured'];
const DEFAULT_CHECKPOINT_COUNT = 10;
const MAX_CHECKPOINTS = 50;
const SENSITIVITY_DBM = -100;

const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function haversineM(a, b) {
  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function hashSeed(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROFILES = {
  urban: { baseDbm: -78, swingDb: 8, deadZoneChance: 0.05, gen: '5g' },
  rural: { baseDbm: -95, swingDb: 10, deadZoneChance: 0.12, gen: '4g' },
  canyon: { baseDbm: -102, swingDb: 9, deadZoneChance: 0.22, gen: '3g' },
};

function classifyDbm(dbm) {
  if (dbm == null) return null;
  if (dbm >= -85) return 'strong';
  if (dbm >= -100) return 'ok';
  if (dbm >= -110) return 'weak';
  return 'dead';
}

function coordElapsedS(coords, i, duration) {
  const t0 = num(coords[0]?.timestamp);
  const ti = num(coords[i]?.timestamp);
  if (t0 !== null && ti !== null) return (ti - t0) / 1000;
  return coords.length > 1 ? (Number(duration) || 0) * (i / (coords.length - 1)) : 0;
}

// One simulated sample per GPS fix (sampleIndex === coord index); original coords are never modified.
function simulateSamples({ routeId, coords, duration, beacons = [], profile = 'rural', seed }) {
  const p = PROFILES[profile] || PROFILES.rural;
  const rand = mulberry32(seed ?? hashSeed(String(routeId)));
  const phase = rand() * Math.PI * 2;
  const sites = beacons.length ? beacons : [{ id: 'wp_end', latitude: coords[coords.length - 1].latitude, longitude: coords[coords.length - 1].longitude }];
  let deadLeft = 0;
  return coords.map((c, i) => {
    const x = coords.length > 1 ? i / (coords.length - 1) : 0;
    if (deadLeft === 0 && rand() < p.deadZoneChance / 6) deadLeft = 3 + Math.floor(rand() * 5);
    const inDead = deadLeft > 0;
    if (inDead) deadLeft -= 1;
    const dbm = inDead
      ? -112 - rand() * 6
      : p.baseDbm + p.swingDb * Math.sin(phase + x * 9) + (rand() - 0.5) * 5;
    const gen = inDead ? '2g' : dbm > -90 ? p.gen : p.gen === '5g' ? '4g' : '3g';
    const connected = !inDead || rand() > 0.6;
    const latency = !connected ? null : Math.round(inDead ? 900 + rand() * 1500 : 60 + (-dbm - 70) * 4 + rand() * 40);
    let best = null;
    for (const s of sites) {
      const d = Math.max(1, haversineM(c, s));
      if (!best || d < best.d) best = { id: s.id, d };
    }
    const beaconRssi = 0 - 25.2 - 22 * Math.log10(best.d);
    return {
      sampleIndex: i,
      timestamp: num(c.timestamp),
      elapsedS: Math.round(coordElapsedS(coords, i, duration) * 100) / 100,
      latitude: c.latitude,
      longitude: c.longitude,
      source: 'simulated',
      gpsAccuracyM: num(c.accuracy) ?? Math.round((5 + rand() * 8) * 10) / 10,
      networkType: 'cellular',
      cellularGeneration: gen,
      isConnected: connected,
      linkLatencyMs: latency,
      cellularRssiDbm: Math.round(dbm * 10) / 10,
      snrDb: Math.round(Math.max(-5, Math.min(30, (dbm + 110) * 0.7 + (rand() - 0.5) * 4)) * 10) / 10,
      linkScore: !connected ? 0 : Math.round(Math.max(0, Math.min(1, (dbm + 115) / 40)) * 100) / 100,
      beaconId: best.id,
      beaconDistanceM: Math.round(best.d * 10) / 10,
      beaconRssiDbm: Math.round(beaconRssi * 10) / 10,
    };
  });
}

// Normalizes instrument-supplied samples; aligns to GPS fixes by sampleIndex, else nearest timestamp.
function normalizeInstrumentSamples(samples, coords, source) {
  const out = [];
  const errors = [];
  const t0 = num(coords[0]?.timestamp);
  samples.forEach((s, n) => {
    let idx = num(s.sampleIndex);
    if (idx === null && num(s.timestamp) !== null && t0 !== null) {
      let bestI = 0;
      let bestDt = Infinity;
      coords.forEach((c, i) => {
        const dt = Math.abs((num(c.timestamp) ?? Infinity) - Number(s.timestamp));
        if (dt < bestDt) { bestDt = dt; bestI = i; }
      });
      idx = bestI;
    }
    if (idx === null || idx < 0 || idx >= coords.length || !Number.isInteger(idx)) {
      errors.push(`samples[${n}]: needs sampleIndex within 0..${coords.length - 1} or a matching timestamp`);
      return;
    }
    const c = coords[idx];
    out.push({
      sampleIndex: idx,
      timestamp: num(c.timestamp),
      elapsedS: null,
      latitude: c.latitude,
      longitude: c.longitude,
      source,
      gpsAccuracyM: num(s.gpsAccuracyM),
      networkType: s.networkType ? String(s.networkType).slice(0, 24) : null,
      cellularGeneration: s.cellularGeneration ? String(s.cellularGeneration).slice(0, 8) : null,
      isConnected: s.isConnected === undefined || s.isConnected === null ? null : !!s.isConnected,
      linkLatencyMs: num(s.linkLatencyMs),
      cellularRssiDbm: num(s.cellularRssiDbm),
      snrDb: num(s.snrDb),
      linkScore: num(s.linkScore),
      beaconId: s.beaconId ? String(s.beaconId).slice(0, 64) : null,
      beaconDistanceM: num(s.beaconDistanceM),
      beaconRssiDbm: num(s.beaconRssiDbm),
    });
  });
  return { samples: out, errors };
}

// Evenly spaced by distance along the recorded path; the last checkpoint is the finish.
function buildCheckpoints({ coords, duration, count = DEFAULT_CHECKPOINT_COUNT }) {
  const n = Math.max(1, Math.min(MAX_CHECKPOINTS, Math.floor(Number(count) || DEFAULT_CHECKPOINT_COUNT)));
  if (!Array.isArray(coords) || coords.length < 2) return [];
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + haversineM(coords[i - 1], coords[i]));
  const total = cum[cum.length - 1];
  const out = [];
  let from = 1;
  for (let k = 1; k <= n; k++) {
    const target = total * (k / n);
    let idx = k === n ? coords.length - 1 : from;
    while (idx < coords.length - 1 && cum[idx] < target) idx++;
    from = Math.min(idx + 1, coords.length - 1);
    out.push({
      seq: k,
      kind: 'auto',
      label: k === n ? 'Finish' : `CP ${k}`,
      note: null,
      sampleIndex: idx,
      latitude: coords[idx].latitude,
      longitude: coords[idx].longitude,
      distanceM: Math.round(cum[idx]),
      elapsedS: Math.round(coordElapsedS(coords, idx, duration) * 10) / 10,
    });
  }
  return out;
}

// Per-checkpoint "leg" rollup over the samples since the previous checkpoint (effective = measured over simulated).
function effectiveSamples(samples) {
  const byIdx = new Map();
  for (const s of samples) {
    const cur = byIdx.get(s.sampleIndex);
    if (!cur || (s.source === 'measured' && cur.source !== 'measured')) byIdx.set(s.sampleIndex, s);
  }
  return [...byIdx.values()].sort((a, b) => a.sampleIndex - b.sampleIndex);
}

function rollupCheckpoints(checkpoints, samples) {
  const eff = effectiveSamples(samples);
  const sorted = [...checkpoints].sort((a, b) => a.sampleIndex - b.sampleIndex);
  let prev = { sampleIndex: -1, elapsedS: 0, distanceM: 0 };
  return sorted.map((cp) => {
    const leg = eff.filter((s) => s.sampleIndex > prev.sampleIndex && s.sampleIndex <= cp.sampleIndex);
    const rssi = leg.map((s) => s.cellularRssiDbm).filter((v) => v !== null && v !== undefined);
    const lat = leg.map((s) => s.linkLatencyMs).filter((v) => v !== null && v !== undefined);
    const beacon = leg.map((s) => s.beaconRssiDbm).filter((v) => v !== null && v !== undefined);
    const atCp = eff.find((s) => s.sampleIndex === cp.sampleIndex);
    const legS = Math.max(0, cp.elapsedS - prev.elapsedS);
    const legM = Math.max(0, cp.distanceM - prev.distanceM);
    const minRssi = rssi.length ? Math.min(...rssi) : null;
    const round1 = (v) => (v === null ? null : Math.round(v * 10) / 10);
    const rf = {
      samples: leg.length,
      sources: [...new Set(leg.map((s) => s.source))],
      minRssiDbm: round1(minRssi),
      meanRssiDbm: round1(rssi.length ? rssi.reduce((a, b) => a + b, 0) / rssi.length : null),
      meanLatencyMs: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null,
      bestBeaconRssiDbm: round1(beacon.length ? Math.max(...beacon) : null),
      beaconMarginDb: round1(beacon.length ? Math.max(...beacon) - SENSITIVITY_DBM : null),
      disconnectedSamples: leg.filter((s) => s.isConnected === false).length,
      generation: atCp?.cellularGeneration || null,
      quality: classifyDbm(minRssi),
    };
    const out = {
      ...cp,
      legS: Math.round(legS * 10) / 10,
      legM,
      legAvgSpeedMps: legS > 0 ? Math.round((legM / legS) * 100) / 100 : null,
      rf,
    };
    prev = cp;
    return out;
  });
}

module.exports = {
  SOURCES,
  DEFAULT_CHECKPOINT_COUNT,
  MAX_CHECKPOINTS,
  PROFILES,
  simulateSamples,
  normalizeInstrumentSamples,
  buildCheckpoints,
  rollupCheckpoints,
  effectiveSamples,
  classifyDbm,
};
