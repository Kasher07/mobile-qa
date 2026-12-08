// Packs the iOS flows of a GitHub run into a few shards (one macOS job each: boot, install and driver start are paid once per
// shard, not once per flow) and remembers how long each flow took, so the next run can balance the shards by duration.
// Used by bin/app-qa.mjs (the Codemagic lane runs every flow in one session and needs none of this).
import fs from 'node:fs';
import path from 'node:path';

import { kitDir } from './app-qa-lib.mjs';

export const DEFAULT_IOS_SHARDS = 4;

/** --ios-shards / APP_QA_IOS_SHARDS: a whole number from 1 to 20. */
export function parseShardCount(v) {
  if (v == null || v === '') return DEFAULT_IOS_SHARDS;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error('--ios-shards takes a whole number from 1 to 20');
  return n;
}

const keyOf = (s) => s.pass + ':' + s.flow;

/** Seconds a flow with no recorded duration is planned at when no flow has one either (a first run): the widget step is far longer than a flow. */
export const DEFAULT_SECONDS = { light: 120, dark: 120, widgets: 900 };

/**
 * Splits shards ({flow, pass}) into at most n groups of about equal duration (longest first, each into the lightest group:
 * LPT). times: { 'light:flow': seconds } of an earlier run; a flow without a time counts as the mean of the known ones, or the
 * seeded DEFAULT_SECONDS of its pass when none is known (the widget step, which has no recorded time, is never planned like a flow).
 * The widget step (pass "widgets") gets a shard of its own when there are other flows and more than one shard. Inside a group the planned order is kept (runner/app-ios-seq.sh runs light flows, the widget
 * step, then dark flows anyway). Empty groups are never returned.
 */
export function packShards(shards, n, times = {}) {
  const widgets = shards.filter((s) => s.pass === 'widgets');
  if (widgets.length && widgets.length < shards.length && n > 1) {
    const rest = packShards(shards.filter((s) => s.pass !== 'widgets'), n - 1, times);
    return [...rest, widgets];
  }
  const known = shards.map((s) => times[keyOf(s)]).filter((t) => t > 0);
  const mean = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 0;
  const weight = (s) => (times[keyOf(s)] > 0 ? times[keyOf(s)] : s.pass === 'widgets' ? DEFAULT_SECONDS.widgets : mean || DEFAULT_SECONDS[s.pass] || 120);
  const groups = Array.from({ length: Math.max(1, Math.min(n, shards.length)) }, () => ({ load: 0, items: [] }));
  const order = shards.map((s, i) => ({ s, i })).sort((a, b) => weight(b.s) - weight(a.s) || a.i - b.i);
  for (const { s, i } of order) {
    const g = groups.reduce((m, x) => (x.load < m.load ? x : m));
    g.items.push({ s, i });
    g.load += weight(s);
  }
  return groups.filter((g) => g.items.length).map((g) => g.items.sort((a, b) => a.i - b.i).map((x) => x.s));
}

/**
 * Seconds one Maestro run of a flow may take on the iOS Simulator: 2.5 times the duration the flow passed in before (recorded by
 * recordFlowTimes), never below the floor (480 s) and never above the cap (1200 s). A flow with no recorded time gets the floor.
 * 2026-12-08: 01-doc-danh-dau-ghi-chu (380 s recorded) was killed twice at the flat 480 s and ended "infra: timeout".
 */
export const FLOW_TIMEOUT_FLOOR_S = 480;
export const FLOW_TIMEOUT_CAP_S = 1200;
export const FLOW_TIMEOUT_FACTOR = 2.5;
export function flowTimeoutSeconds(recorded, { floor = FLOW_TIMEOUT_FLOOR_S, cap = FLOW_TIMEOUT_CAP_S, factor = FLOW_TIMEOUT_FACTOR } = {}) {
  const t = Number(recorded);
  return Math.min(cap, Math.max(floor, t > 0 ? Math.round(t * factor) : floor));
}

/** Packed groups with a "timeout" (seconds) on every flow whose time is known and needs more than the floor (runner/app-ios-seq.sh reads it). */
export const withFlowTimeouts = (groups, times = {}) => groups.map((g) => g.map((s) => {
  const t = flowTimeoutSeconds(times[keyOf(s)]);
  return s.pass !== 'widgets' && t > FLOW_TIMEOUT_FLOOR_S ? { ...s, timeout: t } : s;
}));

/** The ids (1-based, as in iosGroupsInput) of the shards that hold a flow without a green verdict: the logs of those jobs are kept. */
export const badShardIds = (groups, flows) => groups.flatMap((g, i) => (g.some((s) => flows.some((f) => f.name === 'ios/' + s.pass + ' ' + s.flow && f.verdict !== 'green')) ? [String(i + 1)] : []));

/** The workflow's ios_groups input: [{id, shards, device?}], shards being the JSON text of the group's list (a matrix cell holds a string). */
export const iosGroupsInput = (groups, device = 'iphone') => groups.map((g, i) => ({ id: String(i + 1), shards: JSON.stringify(g), ...(device === 'iphone' ? {} : { device }) }));

/** One line for the log: "1: a, dark b | 2: ...". */
export const describeGroups = (groups) => groups.map((g, i) => (i + 1) + ': ' + g.map((s) => (s.pass === 'light' ? '' : s.pass + ' ') + s.flow).join(', ')).join(' | ');

const timesFile = (appId) => path.join(kitDir(), 'flow-times-' + appId + '.json');

export function readFlowTimes(appId, platform, file = timesFile(appId)) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8'))[platform] || {}; } catch { return {}; }
}

/** Seconds of every passed testcase in a junit.xml text (Maestro writes time="..." on each), by testcase name. */
export function junitTimes(xml) {
  const out = {};
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const name = /\bname="([^"]+)"/.exec(m[1])?.[1];
    const t = Number(/\btime="([\d.]+)"/.exec(m[1])?.[1]);
    if (name && t > 0 && !/<failure|<skipped/.test(m[3] || '')) out[name] = t;
  }
  return out;
}

/**
 * After a run: stores each passed flow's duration (the mean of the last two runs, so one slow runner does not skew the next
 * packing). Best effort; the folder layout is <outDir>/<platform>-<pass>-<flow>/junit.xml. Returns the number of flows stored.
 */
export function recordFlowTimes({ appId, platform, outDir, shards, file = timesFile(appId) }) {
  let all = {};
  try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  const prev = all[platform] || {};
  const next = { ...prev };
  let n = 0;
  for (const s of shards) {
    let xml;
    try { xml = fs.readFileSync(path.join(outDir, platform + '-' + s.pass + '-' + s.flow, 'junit.xml'), 'utf8'); } catch { continue; }
    const t = Object.values(junitTimes(xml))[0];
    if (!(t > 0)) continue;
    next[keyOf(s)] = prev[keyOf(s)] > 0 ? Math.round(((prev[keyOf(s)] + t) / 2) * 10) / 10 : Math.round(t * 10) / 10;
    n++;
  }
  if (!n) return 0;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...all, [platform]: next }));
  } catch { /* a time we could not keep only makes the next split even */ }
  return n;
}
