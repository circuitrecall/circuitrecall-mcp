// shared/copper-layers.ts
var COPPER_COUNTS = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32];
var MAX_COPPER = COPPER_COUNTS[COPPER_COUNTS.length - 1];

// shared/route-evidence.ts
var RouterMemoryLimit = class extends Error {
  constructor(message) {
    super(message);
    this.name = "RouterMemoryLimit";
  }
};
var RouterPlaneDeadline = class extends Error {
  constructor() {
    super("Router time budget exhausted during plane-feed allocation. No routing conclusion.");
    this.name = "RouterPlaneDeadline";
  }
};
function routeEvidence(stats, open, checks = {}) {
  const feeds = stats.planeFeedShortfalls ?? [];
  const gaps = stats.tuned?.filter((g) => !g.met) ?? [];
  const keepouts = Math.max(stats.keepoutHits ?? 0, checks.keepoutHits ?? 0);
  const issues = [];
  if (feeds.length) issues.push("plane_feed");
  if (keepouts) issues.push("keepout");
  if (stats.ruleShortfalls) issues.push("width");
  if (gaps.length) issues.push("length");
  if (checks.hardFailed) issues.push("net_rules");
  if (checks.relaxed) issues.push("relaxations");
  if (checks.drcErrors) issues.push("drc");
  const connected = stats.connections === stats.routed && open === 0 && !checks.drcOpen;
  const pending = [];
  if (stats.timedOut) pending.push("budget");
  if (checks.openFmea) pending.push("fmea_review");
  if (checks.drcOpen == null || checks.drcErrors == null) pending.push("kicad");
  if (checks.hardFailed == null || checks.unassessed) pending.push("net_rules");
  if (checks.fabricationUnassessed) pending.push("fabrication_profile");
  const status = !connected || issues.length ? "failed" : pending.length ? "pending" : "verified";
  return {
    status,
    connectivity_complete: connected,
    issues,
    pending,
    ...feeds.length ? { plane_feed_shortfalls: feeds } : {},
    ...keepouts ? { keepout_hits: keepouts } : {},
    ...stats.ruleShortfalls ? { narrow_segments: stats.ruleShortfalls } : {},
    ...gaps.length ? { missed_lengths: gaps } : {}
  };
}
function stackTrial(stats, open, expected, known = {}) {
  const checks = routeEvidence(stats, open, known);
  return {
    scope: "connectivity_only",
    would_connect: checks.connectivity_complete && !stats.timedOut && expected === stats.connections,
    would_finish: checks.status === "verified" && expected === stats.connections,
    checks
  };
}

// shared/router-host.ts
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// shared/route-observation.ts
var active;
function observeCore(core) {
  if (!active) return;
  active.calls++;
  for (const [name, read, size] of [
    ["repair", core.sw_dbg_repair, 7],
    ["reverse", core.sw_dbg_reverse, 7],
    ["sparse", core.sw_dbg_sparse, 20],
    ["frontier", core.sw_dbg_frontier, 11]
  ]) {
    if (!read) continue;
    const counts = active[name] ??= Array(size).fill(0);
    for (let i = 0; i < size; i++) counts[i] += read(i) >>> 0;
  }
}

// shared/router-host.ts
var MAGIC = 826496851;
var VERSION = 1;
var IN_BASE = 12 << 20;
var OPT_RETRY = 1;
var OPT_COMPLETE = 2;
var OPT_RESCUE = 4;
var OPT_ALIGN = 16;
var OPT_TREE = 32;
var OPT_PF = 64;
var OPT_HYPER = 128;
var OPT_FEEDS = 256;
var OPT_ARRAY_BOUNDS = 512;
var OPT_LENGTHS = 1024;
var OPT_CORNERS = 2048;
var OPT_CURRENTS = 4096;
var OPT_COSTS = 8192;
var OPT_FILLED_CONTACTS = 16384;
var OPT_BODY_WIDTHS = 32768;
var OPT_TRACE = 65536;
var OPT_CIRCULAR = 131072;
var OPT_RELIEF = 262144;
var OPT_FLOW = 524288;
var OPT_SOLID_WEB = 268435456;
var OPT_THERMAL = 536870912;
var OPT_FLOW_SURFACES = 134217728;
var OPT_PAIR_RETURNS = 33554432;
var OPT_EXPLICIT_GRID = 67108864;
var OPT_HOLE = 16777216;
var waveSolver;
var portfolio;
var compiled;
var proposal;
var fallbackGrid = false;
function withFallbackGrid(route) {
  const prev = fallbackGrid;
  fallbackGrid = true;
  try {
    return route();
  } finally {
    fallbackGrid = prev;
  }
}
var columns;
function controllerBuild() {
  load();
  return coreRevision;
}
var coreRevision;
var cached;
var passObserver;
function bindWorkerCore(module, revision2) {
  if (compiled || cached) throw new Error("Router core already bound");
  compiled = module;
  coreRevision = revision2;
}
function wasmBytes() {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates2 = [
    join(here, "router-core.wasm"),
    join(here, "../shared/router-core.wasm"),
    join(here, "../mcp-worker/router-core.wasm"),
    join(here, "../lambda-router/router-core.wasm")
  ];
  for (const path of candidates2) {
    try {
      return readFileSync(path);
    } catch {
    }
  }
  throw new Error("router-core.wasm is missing; run node scripts/build-router.mjs");
}
function load() {
  if (cached) return cached;
  if (!compiled) {
    const bytes = wasmBytes();
    coreRevision = digest(bytes);
    compiled = new WebAssembly.Module(bytes);
  }
  const module = compiled;
  let memory;
  const instance = new WebAssembly.Instance(module, {
    env: {
      sw_now_ms: () => performance.now(),
      sw_pass: (plan, pass, contested, work) => passObserver?.(plan, pass, contested, work) ?? 0,
      grow_memory: (pages) => {
        try {
          memory.grow(pages);
          return 1;
        } catch {
          return 0;
        }
      }
    }
  });
  cached = instance.exports;
  memory = cached.memory;
  return cached;
}
var Writer = class {
  buf;
  view;
  u8;
  o = 0;
  strs = [];
  ids = /* @__PURE__ */ new Map();
  limit;
  constructor(cap = 8 << 20, limit = cap) {
    this.limit = limit;
    this.buf = new ArrayBuffer(cap);
    this.view = new DataView(this.buf);
    this.u8 = new Uint8Array(this.buf);
  }
  id(s) {
    if (s == null || s === "") return -1;
    const hit = this.ids.get(s);
    if (hit != null) return hit;
    const i = this.strs.length;
    this.strs.push(s);
    this.ids.set(s, i);
    return i;
  }
  reserve(n) {
    const end = this.o + n;
    if (end > this.limit) throw new RouterMemoryLimit("Router packet exceeds arena budget");
    if (end <= this.buf.byteLength) return;
    const capacity = Math.min(this.limit, Math.max(end, 2 * this.buf.byteLength));
    let buf;
    try {
      buf = new ArrayBuffer(capacity);
    } catch {
      throw new RouterMemoryLimit("Unable to allocate router packet");
    }
    const bytes = new Uint8Array(buf);
    bytes.set(this.u8.subarray(0, this.o));
    this.buf = buf;
    this.view = new DataView(buf);
    this.u8 = bytes;
  }
  u32(v) {
    this.reserve(4);
    this.view.setUint32(this.o, v >>> 0, true);
    this.o += 4;
  }
  i32(v) {
    this.reserve(4);
    this.view.setInt32(this.o, v | 0, true);
    this.o += 4;
  }
  f64(v) {
    this.reserve(8);
    this.view.setFloat64(this.o, v, true);
    this.o += 8;
  }
  bytes() {
    return this.u8.subarray(0, this.o);
  }
};
function requestedLengths(input) {
  return (input.lengthMatch ?? []).map((g) => ({ ...g, nets: [...new Set(g.nets)] })).filter((g) => g.nets.length >= 2);
}
function pack(input, options) {
  const { track, clearance, drill, via, edge, neck, hole } = input.rules;
  for (const [name, value] of Object.entries({ track, clearance, drill, via, edge: edge ?? 0.3, neck: neck ?? 0 }))
    if (!Number.isFinite(value)) throw new Error(`Non-finite routing rule ${name}`);
  if (hole != null && !(Number.isFinite(hole) && hole >= 0)) throw new Error("Non-finite routing rule hole");
  const workerHost = options.workerHost ?? (options.maxExpansions != null && Number.isFinite(options.maxExpansions));
  const memoryMb = options.memoryMb ?? (workerHost ? 96 : 1150);
  const available = Math.floor((hostMemoryMb(workerHost, memoryMb) - 24) * 1048576);
  const w = new Writer(8 << 20, Math.max(4 << 20, available));
  let flags = OPT_HYPER | OPT_RESCUE | OPT_COMPLETE;
  if (input.pours?.length && input.pours.every((p) => p.solidWebClearance != null && p.solidWebClearance > 0 && p.solidWebClearance <= clearance)) flags |= OPT_SOLID_WEB;
  const thermals = (input.thermalRelief ?? []).map((t) => {
    const minThickness = t.minThickness ?? 0.25, clearance2 = t.clearance ?? 0;
    const explicitAngle = t.angle != null;
    const angle = explicitAngle ? t.angle : -9999;
    if (!t.net || !t.layer || !(t.gap > 0) || !(t.spoke > 0) || !(minThickness > 0) || !Number.isFinite(clearance2) || clearance2 < 0 || explicitAngle && (!Number.isFinite(angle) || Math.abs(angle) > 3600))
      throw new Error("Invalid thermal relief for " + (t.net || t.layer));
    return { net: t.net, layer: t.layer, gap: t.gap, spoke: t.spoke, angle, minThickness, clearance: clearance2, pthOnly: t.pthOnly === true };
  });
  if (thermals.length) flags |= OPT_THERMAL;
  if (proposal) flags |= 4194304 | OPT_TRACE;
  if (columns) flags |= 8388608;
  if (!proposal && portfolio && !options.maxExpansions && !options.debug && !options.resume) flags |= 2097152;
  if (waveSolver && !options.maxExpansions) flags |= 1048576;
  if (hole != null && hole > 0) flags |= OPT_HOLE;
  if (options.grid != null) {
    if (portfolio || proposal && !fallbackGrid) throw Error("Use the controller grid for proposal and registration sessions");
    if (!(options.grid >= 0.05 && options.grid <= 0.25)) throw Error("Expected grid pitch in [0.05, 0.25] mm");
    flags |= OPT_EXPLICIT_GRID;
  }
  if (options.debug) flags |= OPT_TRACE;
  if (input.pairClearance?.some((p) => p.relief?.length)) flags |= OPT_RELIEF;
  if (input.outline.circular) {
    const { x0, x1, y0, y1 } = input.outline;
    const width = x1 - x0, height = y1 - y0;
    if (!(width > 0 && height > 0 && Math.abs(width - height) <= 1e-8))
      throw new Error("A circular board requires a square bounding box");
    flags |= OPT_CIRCULAR;
  }
  if (options.retryOpen !== false) flags |= OPT_RETRY;
  if (options.complete === false) flags &= ~OPT_COMPLETE;
  if (options.rescue === false) flags &= ~OPT_RESCUE;
  if (options.alignToBga) flags |= OPT_ALIGN;
  if (options.treeCover) flags |= OPT_TREE;
  if (options.leftoverPathfinder) flags |= OPT_PF;
  const fab = options.fanout;
  const grantsFill = (net) => (input.netLimits?.[net]?.viaInPad ?? fab?.viaInPad) === true;
  const filled = new Set(fab?.enabled === false ? [] : input.planeNets?.filter(grantsFill));
  if (filled.size) {
    if (!(input.rules.drill >= (fab?.minDrill ?? 0) && input.rules.via - input.rules.drill + 1e-12 >= 2 * (fab?.minAnnular ?? 0) && input.rules.clearance >= (fab?.minHoleGap ?? 0)))
      throw new Error("Filled plane outlets need compatible drill, annulus and hole spacing");
    flags |= OPT_FILLED_CONTACTS;
  }
  if (fab?.enabled !== false && !fab?.viaInPad && !(flags & OPT_FILLED_CONTACTS) && fab?.minDrill == null && fab?.minAnnular == null && fab?.minHoleGap == null) flags |= OPT_ARRAY_BOUNDS;
  const lengths = requestedLengths(input);
  if (lengths.length) flags |= OPT_LENGTHS;
  if (input.pads.some((p) => p.oriented)) flags |= OPT_CORNERS;
  if (Object.values(input.netLimits ?? {}).some((v) => v.exact || v.viaCost != null)) flags |= OPT_COSTS;
  const loads = /* @__PURE__ */ new Map();
  const requested = new Set(Object.keys(input.padTrack ?? {}));
  if (requested.size) {
    for (const p of input.pads) {
      const id = p.ref + "." + p.num;
      if (!requested.has(id)) continue;
      const demand = input.padTrack[id];
      if (!p.ref || !p.num || !p.net || !Number.isFinite(demand) || demand < 0 || loads.has(id) && loads.get(id) !== p.net)
        throw new Error("Invalid terminal width assignment for " + id);
      if (demand > 0 && (input.planeNets?.includes(p.net) || input.pours?.some((q) => q.net === p.net)))
        throw new Error("Plane terminals need a plane feed assignment for " + id);
      loads.set(id, p.net);
    }
    if (loads.size !== requested.size) throw new Error("Unknown terminal width assignment");
    flags |= OPT_CURRENTS;
  }
  const flow = new Map(Object.entries(input.terminalFlow ?? {}));
  for (const [n, t] of flow) {
    const pins = input.pads.filter((p) => p.net === n);
    const contacts = pins.map((p) => p.ref + "." + p.num);
    if (t.surfaceFull) {
      if (t.surfaceFull.length !== 2 || !t.surfaceFull.every((w2) => w2 > 0 && w2 <= t.full))
        throw new Error("Invalid surface current rating for " + n);
      flags |= OPT_FLOW_SURFACES;
    }
    const demands = contacts.map((id) => t.terminals[id]);
    const rating = (k) => t.surfaceFull && demands[k] < 0 && !pins[k].drill ? t.surfaceFull[pins[k].back ? 1 : 0] : t.full;
    const sources = demands.filter((a) => a > 0);
    if (new Set(contacts).size !== contacts.length || Object.keys(t.terminals).length !== contacts.length || demands.some((a) => !Number.isFinite(a)) || sources.length !== 1 || Math.abs(demands.reduce((s, a) => s + a, 0)) > 1e-9 * sources[0] || !(t.full > 0 && Number.isFinite(t.full) && t.barrel > 0 && Number.isFinite(t.barrel)) || contacts.some((id, k) => !requested.has(id) || input.padTrack[id] + 1e-9 < rating(k) * (Math.abs(demands[k]) / sources[0]) ** (40 / 23)))
      throw new Error("Incomplete or inconsistent terminal currents for " + n);
    flags |= OPT_FLOW;
  }
  const keep = (input.keepApart ?? []).flatMap((k) => [...new Set(k.to)].filter((other) => other !== k.net).map((other) => ({ ...k, to: [other] })));
  const feeds = Object.entries(input.planeFeed ?? {});
  if (feeds.length) flags |= OPT_FEEDS;
  const layers = input.signal;
  for (const name of layers) w.id(name);
  for (const p of input.pads) {
    w.id(p.net);
    w.id(p.ref);
    w.id(p.num);
  }
  for (const n of Object.keys(input.netWidth ?? {})) w.id(n);
  const bodies = Object.entries(input.bodyWidth ?? {});
  if (bodies.length) flags |= OPT_BODY_WIDTHS;
  for (const [n] of bodies) w.id(n);
  for (const n of Object.keys(input.netRules ?? {})) w.id(n);
  for (const p of input.pours ?? []) {
    w.id(p.net);
    w.id(p.layer);
  }
  for (const t of thermals) {
    w.id(t.net);
    w.id(t.layer);
  }
  for (const n of input.planeNets ?? []) w.id(n);
  for (const k of input.keepouts ?? []) for (const l of k.layers ?? []) w.id(l);
  for (const p of input.pairClearance ?? []) {
    w.id(p.a);
    w.id(p.b);
  }
  if (input.pairReturns?.length) {
    flags |= OPT_PAIR_RETURNS;
    for (const r of input.pairReturns) {
      if (!Number.isFinite(r.max) || r.max < 0) throw new Error("Invalid return via distance");
      w.id(r.net);
      for (const n of new Set(r.to)) w.id(n);
    }
  }
  for (const p of input.diffPairs ?? []) {
    w.id(p.p);
    w.id(p.n);
  }
  for (const k of keep) {
    w.id(k.net);
    for (const t of k.to) w.id(t);
  }
  for (const [n, lim] of Object.entries(input.netLimits ?? {})) {
    w.id(n);
    for (const l of lim.layers ?? []) w.id(l);
  }
  for (const group of lengths) for (const name of group.nets) w.id(name);
  w.u32(MAGIC);
  w.u32(VERSION);
  w.f64(memoryMb);
  w.i32(workerHost ? 1 : 0);
  w.f64(options.deadlineMs ?? 6e4);
  w.f64(options.maxExpansions ?? 0);
  w.i32(options.maxIters ?? 0);
  w.u32(flags);
  if (flags & OPT_EXPLICIT_GRID) w.f64(options.grid);
  w.f64(input.outline.x0);
  w.f64(input.outline.y0);
  w.f64(input.outline.x1);
  w.f64(input.outline.y1);
  w.f64(input.rules.clearance);
  w.f64(input.rules.track);
  w.f64(input.rules.via);
  w.f64(input.rules.drill);
  w.f64(input.rules.edge ?? 0.3);
  w.f64(input.rules.neck ?? 0);
  if (flags & OPT_HOLE) w.f64(hole);
  w.i32(layers.length);
  w.i32(w.strs.length);
  w.i32(input.pads.length);
  w.i32(Object.keys(input.netWidth ?? {}).length);
  w.i32(Object.keys(input.netRules ?? {}).length);
  w.i32(input.pours?.length ?? 0);
  w.i32(input.planeNets?.length ?? 0);
  w.i32(input.keepouts?.length ?? 0);
  w.i32(input.pairClearance?.length ?? 0);
  w.i32(input.diffPairs?.length ?? 0);
  w.i32(keep.length);
  w.i32(options.resume ? 1 : 0);
  const enc = new TextEncoder();
  for (const s of w.strs) w.i32(enc.encode(s).length);
  for (const s of w.strs) {
    const b = enc.encode(s);
    w.reserve(b.length);
    w.u8.set(b, w.o);
    w.o += b.length;
  }
  for (const name of layers) w.i32(w.id(name));
  for (const p of input.pads) {
    w.f64(p.x);
    w.f64(p.y);
    w.f64(p.w);
    w.f64(p.h);
    w.f64(p.drill ?? 0);
    w.i32(p.trapezoid ? 2 : p.shape === "circle" ? 1 : 0);
    w.i32(w.id(p.net));
    w.i32(w.id(p.ref));
    w.i32(w.id(p.num));
    w.i32(p.back ? 1 : 0);
    if (flags & OPT_FILLED_CONTACTS) w.i32(filled.has(p.net) ? 1 : 0);
    if (flags & OPT_CORNERS) w.f64(padRadius(p));
    if (p.trapezoid) {
      if (p.trapezoid.length !== 4 || p.shape !== "rect" || p.oriented)
        throw new Error("Invalid trapezoid at " + p.ref + "." + p.num);
      for (const v of p.trapezoid) {
        w.f64(v.x);
        w.f64(v.y);
      }
    }
    if (flags & OPT_CURRENTS) w.f64(input.padTrack?.[p.ref + "." + p.num] ?? 0);
    if (flags & OPT_FLOW) {
      const t = flow.get(p.net);
      w.f64(t?.terminals[p.ref + "." + p.num] ?? 0);
      w.f64(t?.full ?? 0);
      w.f64(t?.barrel ?? 0);
      if (flags & OPT_FLOW_SURFACES && t && t.terminals[p.ref + "." + p.num] > 0) {
        w.f64(t.surfaceFull?.[0] ?? t.full);
        w.f64(t.surfaceFull?.[1] ?? t.full);
      }
    }
  }
  for (const [n, width] of Object.entries(input.netWidth ?? {})) {
    w.i32(w.id(n));
    w.f64(width);
  }
  if (flags & OPT_BODY_WIDTHS) {
    w.i32(bodies.length);
    for (const [n, width] of bodies) {
      w.i32(w.id(n));
      w.f64(width);
    }
  }
  for (const [n, rule] of Object.entries(input.netRules ?? {})) {
    w.i32(w.id(n));
    w.f64(rule.minWidth ?? 0);
    w.f64(rule.clearance ?? 0);
  }
  for (const p of input.pours ?? []) {
    w.i32(w.id(p.net));
    w.i32(w.id(p.layer));
  }
  for (const n of input.planeNets ?? []) w.i32(w.id(n));
  if (flags & OPT_THERMAL) {
    w.i32(thermals.length);
    for (const t of thermals) {
      w.i32(w.id(t.net));
      w.i32(w.id(t.layer));
      w.f64(t.gap);
      w.f64(t.spoke);
      w.f64(t.angle);
      w.f64(t.minThickness);
      w.f64(t.clearance);
      w.i32(t.pthOnly ? 1 : 0);
    }
  }
  for (const k of input.keepouts ?? []) {
    w.i32(k.points.length);
    for (const pt of k.points) {
      w.f64(pt.x);
      w.f64(pt.y);
    }
    w.i32(k.tracks === false ? 0 : 1);
    w.i32(k.vias === false ? 0 : 1);
    w.i32(k.layers?.length ?? 0);
    for (const l of k.layers ?? []) w.i32(w.id(l));
  }
  for (const p of input.pairClearance ?? []) {
    if (!Number.isFinite(p.mm) || p.mm < 0) throw Error("Invalid pair clearance");
    w.i32(w.id(p.a));
    w.i32(w.id(p.b));
    w.f64(p.mm);
    if (flags & OPT_RELIEF) {
      w.i32(p.relief?.length ?? 0);
      for (const { x, y, r, mm } of p.relief ?? []) {
        if (![x, y, r, mm].every(Number.isFinite) || r <= 0 || mm < 0)
          throw Error("Invalid local pair clearance");
        w.f64(x);
        w.f64(y);
        w.f64(r);
        w.f64(mm);
      }
    }
  }
  for (const p of input.diffPairs ?? []) {
    w.i32(w.id(p.p));
    w.i32(w.id(p.n));
    w.f64(p.gap);
  }
  if (input.pairReturns?.length) {
    w.i32(input.pairReturns.length);
    for (const r of input.pairReturns) {
      const targets = new Set(r.to);
      w.i32(w.id(r.net));
      w.f64(r.max);
      w.i32(targets.size);
      for (const n of targets) w.i32(w.id(n));
    }
  }
  for (const k of keep) {
    w.i32(w.id(k.net));
    w.i32(k.to.length);
    for (const t of k.to) w.i32(w.id(t));
    w.f64(k.gap ?? 0);
  }
  const limits = Object.entries(input.netLimits ?? {});
  w.i32(limits.length);
  for (const [n, lim] of limits) {
    w.i32(w.id(n));
    w.i32(lim.layers?.length ?? 0);
    for (const l of lim.layers ?? []) w.i32(w.id(l));
    w.i32(lim.noVias ? 1 : 0);
    w.f64(lim.criticality ?? 0);
    if (flags & OPT_COSTS) {
      const price = lim.viaCost ?? 1;
      if (!(Math.fround(price) > 0 && price * 24 <= 34028234663852886e22))
        throw new Error("Invalid via cost for " + n);
      w.i32(lim.exact ? 1 : 0);
      w.f64(price);
    }
  }
  if (feeds.length) {
    const index = /* @__PURE__ */ new Map();
    input.pads.forEach((p, i) => {
      const name = p.ref + "." + p.num;
      index.set(name, index.has(name) ? -1 : i);
    });
    w.i32(feeds.length);
    for (const [key, feed] of feeds) {
      const pi = index.get(key);
      if (pi == null || pi < 0 || !Number.isInteger(feed.vias) || feed.vias < 1 || feed.vias > 2147483647 || !Number.isFinite(feed.stub) || feed.stub <= 0)
        throw new Error("Invalid or ambiguous plane feed for " + key);
      w.i32(pi);
      w.i32(feed.vias);
      w.f64(feed.stub);
    }
  }
  if (lengths.length) {
    w.i32(lengths.length);
    for (const group of lengths) {
      const value = group.max ?? group.tolerance ?? 0;
      if (!Number.isFinite(value) || value < 0) throw new Error("Invalid length target");
      w.i32(group.flight?.packages ? 3 : group.flight ? 2 : group.max == null ? 1 : 0);
      w.f64(value);
      w.i32(group.nets.length);
      for (const name of group.nets) w.i32(w.id(name));
      if (group.flight) {
        const { via: via2, rates } = group.flight;
        if (group.nets.length !== 2 || input.signal.length !== 2 || rates.length !== 4 || ![via2, ...rates].every((x) => Number.isFinite(x) && x > 0)) throw Error("Invalid propagation model");
        for (const x of [via2, ...rates]) w.f64(x);
        const offsets = group.flight.packages;
        if (offsets) {
          if (offsets.length !== 2 || !offsets.every((x) => Number.isFinite(x) && x > 0)) throw Error("Invalid package times");
          for (const x of offsets) w.f64(x);
        }
      }
    }
  }
  const checkpointStart = w.o;
  const resume = options.resume;
  if (resume) {
    const c = resume.compiled;
    if (!c || c.model !== revision(input, options)) throw new Error("Checkpoint model or routing options changed");
    const nets = owners(input);
    const id = new Map(nets.map((n, i) => [n, i]));
    if (c.registration) {
      const { active: active2, pitch, roots } = c.registration;
      if (roots.length !== nets.length) throw Error("Changed registration domain");
      w.i32(-1);
      w.i32(active2);
      w.f64(pitch);
      for (const pin of roots) w.i32(pin);
    }
    w.i32(c.plan);
    w.i32(resume.grid.w);
    w.i32(resume.grid.h);
    w.i32(resume.grid.layers);
    w.f64(resume.grid.pitch);
    w.i32(resume.pass);
    w.f64(resume.pres);
    w.f64(c.step);
    w.i32(resume.bestConf);
    w.i32(resume.stall);
    if (resume.serviceProgress?.length !== nets.length + 2) throw Error("Missing negotiation progress");
    for (const v of resume.serviceProgress) w.i32(v);
    w.i32(resume.expansions);
    w.i32(c.searches);
    w.i32(c.failed);
    w.i32(c.enclosed);
    for (const value of c.previous) w.i32(value);
    for (const value of c.ms) w.f64(value);
    w.i32(resume.todo.length);
    for (const name of resume.todo) w.i32(id.get(name) ?? -1);
    w.i32(resume.hist.length / 2);
    for (let i = 0; i < resume.hist.length; i += 2) {
      w.i32(resume.hist[i]);
      w.f64(resume.hist[i + 1]);
    }
    w.i32(c.order.length);
    for (const [n, root, missing] of c.order) {
      w.i32(n);
      w.i32(root);
      w.i32(missing.length);
      for (const pi of missing) w.i32(pi);
      const active2 = resume.routes[nets[n]];
      const quote = Object.hasOwn(c.offers, nets[n]) ? c.offers[nets[n]] : void 0;
      if (quote && (active2.length || quote.length !== 1)) throw new Error("Invalid checkpoint proposal");
      const paths = quote ?? active2;
      w.i32(quote ? -1 : paths.length);
      for (const path of paths) {
        w.i32(path.pad);
        w.i32(path.endPad);
        w.i32(path.states.length);
        w.i32(path.vias.length);
        for (const cell of path.states) w.i32(cell);
        for (const cell of path.vias) w.i32(cell);
      }
    }
    const winner = Buffer.from(c.winner, "base64");
    w.i32(winner.length);
    w.reserve(winner.length);
    w.u8.set(winner, w.o);
    w.o += winner.length;
    const actual = digest(w.u8.subarray(checkpointStart, w.o));
    if (actual !== c.checksum) throw new Error("Incomplete or changed checkpoint");
  }
  return { packet: w.bytes(), strs: w.strs };
}
var owners = (input) => [...new Set(input.pads.map((p) => p.net).filter(Boolean))];
var digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
function revision(input, options) {
  const { deadlineMs, resume, onPass, onProgress, debug, ...strategy } = options;
  const key = createHash("sha256").update(JSON.stringify(["route-pass-2", coreRevision, input, strategy]));
  if (proposal) key.update(proposal.packet);
  if (columns) key.update(columns);
  return key.digest("hex");
}
var CheckpointCapacity = class extends Error {
  code = "CHECKPOINT_WINDOW";
};
function checkpoint(exp, input, options) {
  const len = exp.sw_snapshot();
  if (!len && exp.sw_last_error() === 13) throw new CheckpointCapacity("Insufficient arena for route checkpoint");
  if (!len) throw new Error("Invalid compiled route checkpoint");
  const packet = new Uint8Array(exp.memory.buffer, exp.sw_out_ptr(), len);
  const view = new DataView(packet.buffer, packet.byteOffset, len);
  let pos = 0;
  function i32() {
    const x = view.getInt32(pos, true);
    pos += 4;
    return x;
  }
  function f64() {
    const x = view.getFloat64(pos, true);
    pos += 8;
    return x;
  }
  const ints = (length) => Array.from({ length }, i32);
  const head = i32();
  const registration = head === -1 ? { active: i32(), pitch: f64(), roots: ints(owners(input).length) } : void 0;
  const plan = registration ? i32() : head;
  const grid = { w: i32(), h: i32(), layers: i32(), pitch: f64() };
  const pass = i32(), pres = f64(), step = f64(), bestConf = i32(), stall = i32();
  const serviceProgress = ints(owners(input).length + 2);
  const expansions = i32(), searches = i32(), failed = i32(), enclosed = i32();
  const previous = ints(8), ms = Array.from({ length: 7 }, f64);
  const nets = owners(input);
  const todo = ints(i32()).map((i) => nets[i]);
  const hist = [];
  for (let count = i32(); count > 0; --count) hist.push(i32(), f64());
  const routes = /* @__PURE__ */ Object.create(null);
  const offers = /* @__PURE__ */ Object.create(null);
  const order = [];
  for (let count = i32(); count > 0; --count) {
    const n = i32(), root = i32(), missed = ints(i32());
    order.push([n, root, missed]);
    const paths = [];
    const pathCount = i32();
    for (let k = pathCount === -1 ? 1 : pathCount; k > 0; --k) {
      const pad = i32(), endPad = i32(), ns = i32(), nv = i32();
      paths.push({ pad, endPad, states: ints(ns), vias: ints(nv), stubs: [] });
    }
    if (pathCount === -1) offers[nets[n]] = paths;
    routes[nets[n]] = pathCount === -1 ? [] : paths;
  }
  const size = i32();
  if (pos + size !== len) throw new Error("Invalid compiled checkpoint length");
  const winner = Buffer.from(packet.subarray(pos)).toString("base64");
  return {
    version: 1,
    grid,
    pass,
    pres,
    bestConf,
    stall,
    serviceProgress,
    expansions,
    todo,
    locked: [],
    routes,
    hist,
    compiled: {
      model: revision(input, options),
      checksum: digest(packet),
      registration,
      plan,
      step,
      searches,
      failed,
      enclosed,
      previous,
      ms,
      order,
      offers,
      winner
    }
  };
}
function windowWork(exp, strs) {
  const read = exp.sw_search_work;
  const searchWork = [];
  if (read) for (let n = 0, count = read(-1, 2); n < count; n++) {
    const calls = read(n, 0);
    const plane = read(n, 10), forest = read(n, 11), unusedQuote = read(n, 12);
    if (!calls && !plane && !forest && !unusedQuote) continue;
    searchWork.push({
      net: strs[read(n, 1)],
      calls,
      misses: read(n, 2),
      pricing: read(n, 3),
      strict: read(n, 4),
      other: read(n, 5),
      failed: read(n, 6),
      failedStrict: read(n, 7),
      limited: read(n, 8),
      relaxedCuts: read(n, 9),
      plane,
      forest,
      unusedQuote
    });
  }
  return {
    failedExpansions: read?.(-1, 0) ?? 0,
    failedStrictExpansions: read?.(-1, 1) ?? 0,
    ...searchWork.length ? { searchWork } : {}
  };
}
function decode(bytes, input, strs, work) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 0;
  const u32 = () => {
    const x = v.getUint32(o, true);
    o += 4;
    return x;
  };
  const i32 = () => {
    const x = v.getInt32(o, true);
    o += 4;
    return x;
  };
  const f64 = () => {
    const x = v.getFloat64(o, true);
    o += 8;
    return x;
  };
  if (u32() !== MAGIC || u32() !== VERSION) throw new Error("router-core returned a bad packet");
  const nTrack = i32(), nVia = i32(), nOpen = i32();
  const connections = i32(), routed = i32();
  const iterations = i32(), searches = i32(), failed = i32(), expansions = i32();
  const removedByCheck = i32(), thin = i32(), timedOut = i32(), restored = i32();
  const gw = i32(), gh = i32(), gl = i32(), pitch = f64();
  const setup = f64(), fanout = f64(), negotiate = f64(), legalize = f64(), verify = f64(), total = f64();
  const rescued = i32(), completed = i32(), walledIn = i32();
  const moved = i32(), before = f64(), after = f64();
  const tracks = [];
  for (let i = 0; i < nTrack; i++) {
    const net = strs[i32()] ?? "";
    const layer = input.signal[i32()];
    if (!layer) throw new Error("Compiled router returned an unknown signal layer");
    tracks.push({ net, layer, x1: f64(), y1: f64(), x2: f64(), y2: f64(), width: f64() });
  }
  const vias = [];
  for (let i = 0; i < nVia; i++) vias.push({ net: strs[i32()] ?? "", x: f64(), y: f64(), size: f64(), drill: f64() });
  const unrouted = [];
  for (let i = 0; i < nOpen; i++) {
    const net = strs[i32()] ?? "";
    const ref = strs[i32()] ?? "";
    const num = strs[i32()] ?? "";
    unrouted.push({ net, pad: `${ref}.${num}` });
  }
  if (u32() !== 827020116) throw new Error("Missing compiled route feedback");
  const offers = i32(), retained = i32(), requeued = i32();
  const open = unrouted.map(({ net, pad }) => {
    const code = i32(), count = i32();
    const blockers = Array.from({ length: count }, () => strs[i32()]);
    const cause = ["channel-congestion", "plane-drop", "layer-count", "placement-boxed"][code];
    const pending = "The routing allowance ended with this terminal group unresolved.";
    const reasons = [
      "The selected corridors did not connect this terminal group.",
      "The plane model did not connect this terminal group. Check the filled islands and drop sites.",
      "The permitted layer and via choices left this terminal group open.",
      "No sampled launch cleared the pad at the assigned geometry."
    ];
    const options = [
      "Check corridor space and neighboring trace assignments.",
      "Check plane access and the continuity of the return copper.",
      "Check whether the design permits a via or another signal layer.",
      "Check pad clearance and neighboring placement before changing the escape."
    ];
    const detail = blockers.length ? " Proposed copper conflicts with " + blockers.join(", ") + "." : "";
    return {
      net,
      pad,
      cause,
      blocked_by_nets: blockers,
      blocked_by_parts: [],
      reason: (timedOut ? pending : reasons[code]) + detail,
      suggested_fix: options[code]
    };
  });
  const planeFeedShortfalls = [];
  const lengths = requestedLengths(input);
  const tuned = [];
  const escape = [];
  let terminalAccess;
  let access;
  let controller;
  while (o < bytes.length) {
    const id = i32();
    if (id === -8) {
      const required = i32(), launches = i32(), count = i32();
      if (count < 0 || count > required || required > input.pads.length || launches < 0 || launches > required)
        throw Error("Invalid registered terminal count");
      const kinds = ["unmeasured", "closed", "unsampled", "sampled", "restricted"];
      const pads = Array.from({ length: count }, () => {
        const index = i32(), flags = i32(), halfPitch = f64(), landing = kinds[flags & 7];
        if (!input.pads[index] || !landing || !(halfPitch >= 0 && halfPitch <= 1)) throw Error("Invalid terminal survey");
        return { index, surface: !!(flags & 8), missedDrop: !!(flags & 16), halfPitch, landing };
      });
      terminalAccess = { required, launches, pads };
      const packages = new Map(escape.map((e) => [e.ref, e]));
      const unresolved = new Map(open.map((o2) => [JSON.stringify([o2.net, o2.pad]), o2]));
      for (const row of pads) {
        const p2 = input.pads[row.index], part = p2.ref == null ? void 0 : packages.get(p2.ref);
        if (part) {
          const a = part.localAccess ??= { interior: 0, closed: 0, unsampled: 0, missingLaunch: 0 };
          if (row.halfPitch) a.interior++;
          if (!row.surface) a.missingLaunch++;
          if (row.landing === "closed" || row.landing === "unsampled") a[row.landing]++;
        }
        const issue = unresolved.get(JSON.stringify([p2.net, p2.ref + "." + p2.num]));
        if (!issue) continue;
        if (row.landing === "closed") {
          issue.reason += " No standard via fits in the four adjacent ball gaps at this clearance.";
          issue.suggested_fix = "Check a permitted smaller landing or a surface escape to a remote via.";
        } else if (row.landing === "unsampled") issue.reason += " No registered gap center admitted a standard via.";
        if (row.missedDrop) issue.reason += " Direct plane fanout left this pad without a drop.";
        if (!row.surface) issue.reason += " No surface launch was registered.";
      }
      continue;
    }
    if (id === -7 && controller) {
      controller.partialBids = i32();
      controller.pathsReused = i32();
      controller.partialGains = i32();
      controller.partialWork = i32();
      continue;
    }
    if (id === -6 && controller) {
      controller.detours = i32();
      controller.detourGains = i32();
      controller.detourWork = i32();
      continue;
    }
    if (id === -5) {
      access = { surveys: i32(), scarce: i32(), viaOnly: i32(), repeated: i32() };
      continue;
    }
    if (id === -4 && controller) {
      controller.branchTrials = i32();
      controller.branchGains = i32();
      continue;
    }
    if (id === -3) {
      controller = {
        planned: i32(),
        detailed: i32(),
        checked: i32(),
        kept: i32(),
        widest: i32(),
        trees: i32(),
        wide: i32(),
        rerooted: i32(),
        rejected: i32(),
        extended: i32(),
        recovered: i32()
      };
      continue;
    }
    if (id === -2) {
      const { nets, flight } = lengths[i32()];
      tuned.push({ nets, ...flight ? { unit: "ps", packagePs: flight.packages } : {}, before: f64(), after: f64(), max: f64(), met: !!i32(), bumps: i32() });
      continue;
    }
    if (id === -1) {
      const ref = strs[i32()], pitch2 = f64(), signalPins = i32(), signalRings = i32();
      const tracesPerChannel = i32(), tracesBetweenBalls = i32(), outerOnTop = !!i32();
      const needed = i32(), ringsThatFit = i32(), unescapable = i32();
      const feasible = unescapable === 0;
      const diagnosis = feasible ? "" : needed < 0 ? "no escape channel fits between the balls of " + ref + " at this pitch, via and trace/space" : "needs " + needed + " signal layers to escape " + ref;
      escape.push({
        ref,
        kind: "bga",
        pitch: pitch2,
        signalPins,
        signalRings,
        tracesPerChannel,
        tracesBetweenBalls,
        outerOnTop,
        topInnerRings: outerOnTop ? tracesBetweenBalls : 0,
        ringsPerInnerLayer: tracesPerChannel,
        signalLayers: gl,
        signalLayersNeeded: needed < 0 ? Infinity : needed,
        ringsThatFit,
        feasible,
        unescapable,
        diagnosis
      });
      continue;
    }
    const p = input.pads[id];
    planeFeedShortfalls.push({ pad: p.ref + "." + p.num, placed: i32(), requested: i32(), stub: f64() });
  }
  return {
    tracks,
    vias,
    unrouted,
    ...open.length ? { open } : {},
    ...escape.length ? { escape } : {},
    stats: {
      ...lengths.length ? { tuned } : {},
      ...planeFeedShortfalls.length ? { planeFeedShortfalls } : {},
      ...terminalAccess ? { terminalAccess } : {},
      ...access ? { access } : {},
      ...controller ? { controller } : {},
      ...offers || requeued ? { feedback: { offers, retained, requeued } } : {},
      connections,
      routed,
      iterations,
      searches,
      failedSearches: failed,
      expansions,
      ...work,
      removedByCheck,
      thinConnections: thin,
      ms: { setup, fanout, negotiate, legalize, verify, total },
      grid: { w: gw, h: gh, layers: gl, pitch },
      timedOut: !!timedOut,
      restoredBestPass: !!restored,
      ...rescued ? { rescued } : {},
      ...completed ? { completed } : {},
      ...walledIn ? { walledIn } : {},
      ...moved || before ? { keptApart: { moved, before: Math.round(before * 10) / 10, after: Math.round(after * 10) / 10 } } : {}
    }
  };
}
function observe(exp, input, options, strs, start, initialCpu) {
  const send = options.debug;
  const phases = ["host", "pre_route", "route", "polish"];
  const events = [
    "",
    "plan",
    "negotiate",
    "search_heartbeat",
    "pass",
    "legalize",
    "materialize",
    "board",
    "probe",
    "proposal",
    "realize",
    "recheck",
    "commit",
    "rollback",
    "finalize",
    "retain_plan",
    "discard_plan",
    "defer",
    "resume",
    "stop",
    "pour_groups",
    "choose"
  ];
  const reasons = [
    "initial",
    "reprice",
    "collision",
    "plane_role",
    "protected",
    "no_group_launch",
    "no_offer",
    "fixed_crossing",
    "lost_branch",
    "grid_conflict",
    "candidate_geometry",
    "no_gain",
    "bridge_check",
    "group_or_quality_loss",
    "memory",
    "work_budget",
    "deadline",
    "changed_dependency",
    "broader_retry",
    "no_more_offers",
    "connected",
    "alternate_pitch",
    "changed",
    "search_limited",
    "checkpoint",
    "incomplete",
    "engine_error",
    "mapped",
    "direct",
    "wave",
    "spans",
    "return_access",
    "anchor_witness",
    "separated_pour",
    "branch_contact",
    "no_conflicting_drop",
    "multiple_drops",
    "shared_or_missing_drop",
    "protected_drop",
    "connected_lead",
    "other_conflicts",
    "no_landing",
    "drop_origin",
    "moved_drop",
    "held_approach",
    "repeated_limit",
    "reserve_recovery",
    "gain_per_work",
    "split_tree",
    "clipped_offer",
    "displaced_walk",
    "paired_approach",
    "reclaim_approach",
    "held_crossing",
    "empty_corridor",
    "same_frontier",
    "passage_trade",
    "passage_budget",
    "shared_cut",
    "earlier_choice",
    "sibling",
    "requoted",
    "divider_cut",
    "opening_use",
    "bundle_order",
    "merge_trees",
    "forest_replan",
    "causal_replay"
  ];
  const failures = [
    "",
    "empty_tree",
    "no_pad_access",
    "occupied_tree",
    "interrupted",
    "no_free_launch",
    "tree_enclosed",
    "work_limited",
    "grid_miss"
  ];
  const terminal = (i) => input.pads[i].ref + "." + input.pads[i].num;
  const methods = ["survey", "reuse", "attach", "leaf", "detour", "counter", "bridge", "reland", "facing", "rejoin", "channel", "splice", "reclaim", "bypass", "corridors", "load_tree", "decision", "junction", "cascade"];
  const totals = phases.map(() => ({ wallMs: 0, cpuMs: initialCpu ? 0 : null, expansions: 0 }));
  let last = start, previous = 0, phase = 0, high = 0, lastWork = 0, ordinal = 0;
  let bestAt, bestVias;
  const model = revision(input, options);
  const inputHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  send(JSON.stringify({
    event: "request",
    at: (/* @__PURE__ */ new Date()).toISOString(),
    model,
    inputHash,
    core: coreRevision,
    resumed: !!options.resume,
    signal: input.signal,
    pads: input.pads.length,
    deadlineMs: options.deadlineMs,
    cpu: initialCpu ? "process" : "unavailable"
  }));
  return (plan, id, ptr, size) => {
    const [
      next,
      why,
      owner,
      method,
      blocker,
      scope,
      pad,
      hint,
      total,
      open,
      best,
      work,
      searches,
      failed,
      bytes,
      pitch,
      round,
      clipped,
      vias,
      removed,
      err,
      projected,
      spans,
      cause,
      source,
      near,
      access,
      goals,
      seeds,
      calls,
      pops,
      limits,
      offsetPairs,
      offsetJoins,
      containedMisses,
      priorPath,
      required,
      ceiling,
      skipped,
      dropsRejected,
      leadsRejected,
      reachedSites,
      offWaveSites,
      offWaveGroups,
      bentJoins,
      scopedOut,
      duplicatePitches,
      gridLo,
      gridHi,
      memoryLimit,
      arenaBase,
      requested,
      finished,
      clippedOwners,
      retryableMisses,
      lostOffers,
      branches,
      conflictedOwners,
      uncontestedBranches,
      heavy,
      heaviestWork,
      activeWork,
      repeatMiss,
      recover,
      broadPads,
      surveyedPads,
      offers,
      clippedSid,
      ownerWork,
      nextWork,
      limitedWork,
      heldOwners,
      heldWork
    ] = new Int32Array(exp.memory.buffer, ptr, size);
    const event = events[id], p = input.pads[pad];
    const cost = event === "pass" && clippedOwners ? new Int32Array(exp.memory.buffer, ownerWork, clippedOwners) : null;
    const now = performance.now(), usage = initialCpu && process.cpuUsage(initialCpu);
    const cpu = usage && (usage.user + usage.system) / 1e3, segment = totals[phase];
    segment.wallMs += now - last;
    if (event !== "resume") segment.expansions += work - lastWork;
    if (cpu != null && segment.cpuMs != null) {
      segment.cpuMs += cpu - previous;
      previous = cpu;
    }
    phase = next;
    last = now;
    lastWork = work;
    high = Math.max(high, bytes >>> 0);
    if (event === "retain_plan") {
      bestAt = now;
      bestVias = vias;
    }
    send(JSON.stringify({
      event,
      seq: ++ordinal,
      at: (/* @__PURE__ */ new Date()).toISOString(),
      wallMs: now - start,
      processCpuMs: cpu,
      plan,
      phase: phases[phase],
      reason: reasons[why],
      method: methods[method],
      owner: strs[owner],
      witness: event === "choose" ? void 0 : strs[blocker],
      terminal: p ? p.ref + "." + p.num : void 0,
      replan: plan === 0 && (reasons[why] === "passage_budget" || event === "probe" && reasons[why] === "passage_trade") ? { conflicted: scope, firstWork: hint, selected: event === "probe" } : void 0,
      passages: plan > 0 && event === "probe" && reasons[why] === "passage_trade" ? { twoOptions: scope, backAssigned: hint } : void 0,
      sectionFlow: phase === 1 && event === "proposal" && reasons[why] === "shared_cut" && methods[method] === "corridors" ? { assigned: scope, contested: hint } : void 0,
      coverageTrade: phase === 2 && reasons[why] === "gain_per_work" && methods[method] === "decision" ? { eligible: scope, provisionalGain: hint } : void 0,
      pathAssignment: phase === 2 && reasons[why] === "reprice" && methods[method] === "decision" ? { eligible: scope, reinstated: hint } : void 0,
      selection: event === "choose" ? { eligible: scope, runnerUp: strs[blocker], runnerMethod: methods[hint] } : void 0,
      scope: event === "choose" ? void 0 : scope,
      pass: event === "pass" ? hint : round,
      pitchMm: pitch / 1e6 || void 0,
      expansions: work,
      searches,
      failedSearches: failed,
      windowLimits: clipped,
      containedMisses,
      // A nested window proof is independent of the outer tree repair.
      scopedOut: reasons[why] === "divider_cut" ? void 0 : scopedOut,
      negotiation: requested && (event === "pass" || event === "search_heartbeat" && finished < requested) ? {
        requested,
        finished,
        clippedOwners,
        lostOffers,
        heaviest: strs[heavy],
        heaviestWork,
        activeWork,
        ...event === "pass" ? {
          retryableMisses,
          conflictedOwners,
          branches,
          uncontestedBranches,
          repeatMiss,
          next: recover === 3 ? "strict_after_empty" : recover === 2 ? "reserve_recovery" : recover ? "strict_after_repeat" : void 0,
          nextWork,
          limitedWork,
          broadPads,
          surveyedPads,
          offers,
          heldOwners,
          heldWork,
          limited: cost ? Array.from(
            new Int32Array(exp.memory.buffer, clippedSid, clippedOwners),
            (sid, i) => [strs[sid], cost[i]]
          ) : []
        } : {}
      } : void 0,
      splice: methods[method] === "splice" ? event === "probe" ? { states: hint } : event === "proposal" ? { vias: hint } : event === "defer" ? { work: hint } : void 0 : void 0,
      approachCells: reasons[why] === "held_approach" || reasons[why] === "paired_approach" || reasons[why] === "reclaim_approach" ? hint : void 0,
      // Preserve the cut family used by aggregate reports. Record which
      // frontier was exhausted before the detailed search.
      miss: cause ? {
        reason: cause === 9 ? "tree_enclosed" : failures[cause],
        cutFrontier: cause === 9 ? "source" : cause === 6 ? "tree" : void 0,
        priorPath: !!priorPath,
        terminal: terminal(source),
        nearest: terminal(near),
        access,
        goals,
        finalSeeds: seeds,
        windows: calls,
        expansions: pops,
        limited: limits,
        restore: required ? { required, ceiling, skipped } : void 0
      } : void 0,
      pour: event === "pour_groups" ? {
        groups: scope,
        withPlatedPad: hint,
        projected,
        spans,
        offsetPairs,
        offsetJoins,
        dropsRejected,
        leadsRejected,
        reachedSites,
        offWaveSites,
        offWaveGroups,
        bentJoins
      } : void 0,
      pathCuts: phase === 2 && reasons[why] === "shared_cut" && methods[method] === "corridors" ? scope : void 0,
      corridors: phase !== 2 && reasons[why] === "shared_cut" && methods[method] === "corridors" ? owner < 0 ? { requests: scope, sharedTrees: hint } : { requests: scope, signalLayer: hint - 1 } : void 0,
      rootedBranches: ["commit", "rollback", "recheck"].includes(event) ? hint : void 0,
      duplicatePitches: event === "retain_plan" || event === "discard_plan" ? duplicatePitches : void 0,
      landingTrades: event === "negotiate" ? hint : void 0,
      landingDecision: reasons[why] === "drop_origin" ? { cell: hint, contacts: scope } : reasons[why] === "moved_drop" ? { cell: hint, keptJunction: scope > 1 } : void 0,
      bundleOrder: reasons[why] === "bundle_order" && methods[method] === "corridors" ? { pending: scope, changedFaces: hint } : void 0,
      treeMerge: reasons[why] === "merge_trees" ? { owners: scope, joined: hint } : void 0,
      openingUse: reasons[why] === "opening_use" ? { claims: scope, contestedOwners: hint } : void 0,
      opening: event === "probe" && reasons[why] === "shared_cut" && methods[method] === "survey" ? { alternatives: scope, step: hint < 0 ? null : hint } : void 0,
      launches: reasons[why] === "branch_contact" ? { sampled: scope, free: hint, blockedByVia: strs[blocker] } : void 0,
      destination: event === "probe" && (reasons[why] === "separated_pour" || reasons[why] === "split_tree" || methods[method] === "facing") ? terminal(hint) : void 0,
      heldOwner: event === "probe" && reasons[why] === "anchor_witness" ? strs[hint] : void 0,
      protectedCount: event === "proposal" && reasons[why] !== "shared_cut" && methods[method] !== "decision" && methods[method] !== "junction" ? scope - hint : void 0,
      decision: methods[method] === "junction" ? {
        resource: strs[blocker],
        owners: scope,
        outlets: event === "proposal" ? hint : void 0,
        signals: event === "probe" ? hint : void 0
      } : methods[method] === "decision" ? {
        resource: strs[blocker],
        owners: scope,
        probeWork: event === "rollback" ? hint : void 0,
        branch: event === "proposal" ? hint : void 0,
        order: event === "realize" ? hint : void 0,
        gain: event === "commit" ? hint : void 0
      } : void 0,
      total,
      planBoard: open < 0 ? null : { joins: total - open, open, vias, removed },
      retained: best < 0 ? null : { joins: total - best, open: best, vias: bestVias },
      sinceRetainedMs: bestAt == null ? null : now - bestAt,
      checked: open < 0 ? "no_plan_assessment" : "router_model",
      pending: ["kicad", "net_rules"],
      arenaBytes: bytes >>> 0,
      error: err || void 0,
      ...gridLo != null && (event === "negotiate" || event === "stop") ? {
        memory: { gridBytes: (gridLo >>> 0) + gridHi * 4294967296, arenaBase, limitBytes: memoryLimit, liveBytes: bytes }
      } : {},
      ...event === "stop" ? {
        sampledPeakArena: high,
        wasmBytes: exp.memory.buffer.byteLength,
        phases: Object.fromEntries(phases.map((key, i) => [key, totals[i]]))
      } : {}
    }));
    return 0;
  };
}
function routeCore(input, options = {}) {
  const start = options.debug ? performance.now() : 0;
  const cpu = options.debug && typeof process.cpuUsage === "function" ? process.cpuUsage() : void 0;
  const exp = load();
  if (passObserver) throw new Error("Cannot reenter a running router instance");
  const { packet, strs } = pack(input, options);
  if (process.env.SW_DUMP) {
    const v = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const lens = [];
    for (let i = 0; i < 12; i++) lens.push(v.getInt32(172 + i * 4, true));
    console.error("host lens", lens, "nStr", v.getInt32(128, true), "nPad", v.getInt32(132, true));
  }
  exp.sw_set_in_len(packet.length);
  const base = exp.sw_in_ptr(), needed = base + packet.length - exp.memory.buffer.byteLength;
  if (needed > 0) {
    try {
      exp.memory.grow(Math.ceil(needed / 65536));
    } catch {
      throw new RouterMemoryLimit("Unable to map route input and checkpoint");
    }
  }
  new Uint8Array(exp.memory.buffer).set(packet, base);
  if (process.env.SW_DUMP) {
    const v = new DataView(exp.memory.buffer);
    const lens = [];
    for (let i = 0; i < 12; i++) lens.push(v.getInt32(base + 172 + i * 4, true));
    console.error("wasm lens before", lens);
  }
  let ok = 0;
  let pending;
  portfolio?.bindRevision?.(revision(input, options));
  const trace = options.debug ? observe(exp, input, options, strs, start, cpu) : void 0;
  passObserver = (plan, pass, conflicted, expansions) => {
    if (pass === -15) proposal?.select?.(plan);
    if (pass === -1023) return proposal?.firstCandidate?.(conflicted) ? 1 : 0;
    if (pass === -1021) return columns?.byteLength ?? 0;
    if (pass === -1022) {
      if (!columns || columns.byteLength !== expansions) return 0;
      new Uint8Array(exp.memory.buffer, conflicted, expansions).set(columns);
      return expansions;
    }
    if (pass === -1017) return proposal?.packet.byteLength ?? 0;
    if (pass === -1018) {
      if (!proposal || proposal.packet.byteLength !== expansions) return 0;
      new Uint8Array(exp.memory.buffer, conflicted, expansions).set(proposal.packet);
      return expansions;
    }
    if (pass === -1019 || pass === -1020) {
      proposal?.record(pass, plan, new Uint8Array(exp.memory.buffer, conflicted, expansions).slice());
      return 0;
    }
    if (pass === -1010 || pass === -1011) {
      try {
        if (pass === -1010) return portfolio?.start(
          compiled,
          packet,
          plan,
          expansions ? new Int32Array(exp.memory.buffer, conflicted, expansions).slice() : void 0
        ) ? 1 : 0;
        return portfolio?.collect(plan, new Uint8Array(exp.memory.buffer, conflicted, 3 << 20), expansions) ?? 0;
      } catch {
        portfolio?.cancel(plan);
        return 0;
      }
    }
    if (pass === -1016) {
      if (portfolio?.transfer && expansions === 8) {
        const [gaps, peers, launches, proposed, accepted, work, used, invalid] = new Int32Array(exp.memory.buffer, conflicted, 8);
        portfolio.transfer({ gaps, peers, launches, proposed, accepted: !!accepted, expansions: work, used, invalid });
      }
      return 0;
    }
    if (pass === -1015) {
      if (portfolio?.observe && expansions === 12) {
        const [open, retainedOpen, accepted, merged, snapshots, indexed, duplicates, reusedRows, lo, hi, baseLo, baseHi] = new Uint32Array(exp.memory.buffer, conflicted, expansions);
        portfolio.observe({
          slot: plan,
          open,
          retainedOpen,
          accepted: !!accepted,
          merged: !!merged,
          snapshots,
          indexed,
          duplicates,
          reusedRows,
          resourceVisits: hi * 2 ** 32 + lo,
          linearVisits: baseHi * 2 ** 32 + baseLo
        });
      }
      return 0;
    }
    if (pass === -1014) return options.onPass ? 0 : 1;
    if (pass === -1012 || pass === -1013) return 0;
    if (pass === -30) {
      options.onProgress?.(
        Math.min(93, 50 + plan * 30),
        "Plan " + (plan + 1) + " legalize, " + conflicted + " owners still open"
      );
      return 0;
    }
    if (pass <= -1e3 && pass >= -1003) {
      try {
        return waveSolver?.(new Int32Array(exp.memory.buffer, conflicted, expansions), pass) ?? 0;
      } catch {
        return 0;
      }
    }
    if (pass < 0) return trace?.(plan, -pass, conflicted, expansions) ?? 0;
    options.onProgress?.(
      Math.min(94, 5 + plan * 30 + pass * 2),
      "Plan " + (plan + 1) + " pass " + pass + ", " + conflicted + " owners pending legalization"
    );
    let snapshot;
    const save = () => snapshot ??= checkpoint(exp, input, options);
    if (!options.onPass?.({ plan, pass, conflicted, expansions }, save)) return 0;
    pending = save();
    return 1;
  };
  try {
    ok = exp.sw_route();
  } catch (e) {
    if (e instanceof CheckpointCapacity || e instanceof RouterMemoryLimit) throw e;
    let stage = -1, heap = -1, err = -1;
    try {
      stage = exp.sw_dbg_stage();
      heap = exp.sw_heap_used_now();
      err = exp.sw_last_error();
    } catch {
    }
    throw new Error(`router-core trap stage=${stage} heap=${heap} err=${err} ${e.message}`);
  } finally {
    passObserver = void 0;
    portfolio?.cancel();
  }
  if (ok === 2 && pending) {
    return { checkpoint: pending, tracks: [], vias: [], unrouted: [], stats: {
      yielded: true,
      grid: pending.grid,
      connections: 0,
      routed: 0,
      iterations: pending.pass,
      expansions: pending.expansions + pending.compiled.previous[0],
      searches: pending.compiled.searches,
      failedSearches: pending.compiled.failed,
      ...windowWork(exp, strs),
      removedByCheck: 0,
      thinConnections: 0,
      timedOut: false,
      restoredBestPass: false,
      ms: {
        setup: pending.compiled.ms[2],
        fanout: pending.compiled.ms[3],
        negotiate: pending.compiled.ms[1],
        legalize: 0,
        verify: 0,
        total: pending.compiled.ms[0]
      }
    } };
  }
  if (!ok) {
    if (exp.sw_last_error() === 41) throw Error("Invalid retained layer, owner, or dimensions");
    if (exp.sw_last_error() === 40) throw new Error("Invalid board proposal or grid registration");
    if (exp.sw_last_error() === 37) throw new RouterPlaneDeadline();
    if (exp.sw_last_error() === 35) throw new Error("Invalid differential pair. Two distinct nets with pads and a finite non-negative gap are required.");
    if (exp.sw_last_error() === 36) throw new Error("Conflicting differential pair assignments. Each net can have only one partner and one target gap on this stack.");
    const detail = `router-core failed (${exp.sw_last_error()}) stage=${exp.sw_dbg_stage()} in=${packet.length}`;
    if (exp.sw_last_error() === 13) throw new RouterMemoryLimit(detail);
    throw new Error(detail);
  }
  const outLen = exp.sw_out_len();
  if (outLen < 32) throw new Error(`router-core short output ${outLen}`);
  const out = new Uint8Array(exp.memory.buffer, exp.sw_out_ptr(), outLen);
  if (process.env.SW_DUMP) {
    const acc = [];
    for (let i = 0; i < Math.min(exp.sw_dbg_pads(), 80); i++) acc.push(exp.sw_dbg_acc_at(i));
    console.error("dbg", { fail: exp.sw_dbg_fail_layer() ? { net: exp.sw_dbg_fail_net(), layer: exp.sw_dbg_fail_layer() - 1, x1: exp.sw_dbg_fail_x1(), y1: exp.sw_dbg_fail_y1(), x2: exp.sw_dbg_fail_x2(), y2: exp.sw_dbg_fail_y2(), w: exp.sw_dbg_fail_w(), d: exp.sw_dbg_fail_d() } : null, heap: exp.sw_heap_used_now(), noaccess: exp.sw_dbg_noaccess() });
  }
  observeCore(exp);
  return decode(out, input, strs, windowWork(exp, strs));
}
function hostMemoryMb(workerHost, memoryMb) {
  if (memoryMb && memoryMb > 0) return Math.min(memoryMb, workerHost ? 96 : 1792);
  return workerHost ? 96 : 1150;
}
function padRadius(p) {
  const o = p.oriented;
  if (!o) return 0;
  const r = o.radius ?? 0;
  if (o.degrees !== 0 || p.shape !== "rect" || p.drill || o.w !== p.w || o.h !== p.h || !Number.isFinite(r) || r < 0 || 2 * r > Math.min(p.w, p.h)) {
    throw new Error("Unsupported native pad geometry at " + p.ref + "." + p.num);
  }
  if (![p.x * 1e3, p.y * 1e3, p.w * 500, p.h * 500].every((v) => Math.abs(v - Math.round(v)) < 1e-7)) return 0;
  return Math.floor(1e3 * r + 1e-8) / 1e3;
}

// shared/fine-pitch-grid.ts
var FINE_PITCH = 0.15;
var HEADROOM = 8;
function denseFineRefs(input) {
  const need = input.rules.track + 2 * input.rules.clearance;
  const by = /* @__PURE__ */ new Map();
  for (const p of input.pads) {
    if (!p.ref || p.drill || !p.net) continue;
    const list = by.get(p.ref);
    if (list) list.push(p);
    else by.set(p.ref, [p]);
  }
  const refs = /* @__PURE__ */ new Set();
  for (const [ref, pads] of by) {
    if (pads.length < 12) continue;
    let fine = 0;
    for (let i = 0; i < pads.length; i++) {
      let best = Infinity, mate = -1;
      for (let j = 0; j < pads.length; j++) if (i !== j) {
        const d = Math.hypot(pads[i].x - pads[j].x, pads[i].y - pads[j].y);
        if (d > 0.05 && d < best) {
          best = d;
          mate = j;
        }
      }
      if (!(best > 0.35 && best <= 0.85) || mate < 0) continue;
      const a = pads[i], b = pads[mate];
      const dx = Math.abs(a.x - b.x), dy = Math.abs(a.y - b.y);
      const span = dx >= dy ? (a.w + b.w) / 2 : (a.h + b.h) / 2;
      const gap = best - span;
      if (gap >= -1e-6 && gap < need - 1e-9) fine++;
    }
    if (fine >= 12) refs.add(ref);
  }
  return refs;
}
function fineGridFits(input, memoryMb, workerHost = false, pitch = FINE_PITCH) {
  const width = input.outline.x1 - input.outline.x0;
  const height = input.outline.y1 - input.outline.y0;
  if (!(width > 0 && height > 0 && input.signal.length > 0 && pitch > 0)) return false;
  const cols = Math.ceil(width / pitch) + 1, rows = Math.ceil(height / pitch) + 1;
  if (cols > 2e4 || rows > 2e4) return false;
  const bytes = cols * rows * (64 * input.signal.length + 16);
  const cap = workerHost ? 96 : 1792;
  const mb = Math.min(memoryMb ?? (workerHost ? 96 : 1150), cap);
  return bytes * HEADROOM <= mb * 2 ** 20;
}

// shared/plane.ts
function pourGroups(opts) {
  const step = opts.step ?? 0.3;
  const inset = opts.inset ?? 0.5;
  const o = opts.outline;
  const w = Math.max(1, Math.ceil((o.x1 - o.x0) / step));
  const h = Math.max(1, Math.ceil((o.y1 - o.y0) / step));
  const free = new Uint8Array(w * h);
  const X = (i) => o.x0 + (i + 0.5) * step;
  const Y = (j) => o.y0 + (j + 0.5) * step;
  for (let j = 0; j < h; j++) {
    const y = Y(j);
    for (let i = 0; i < w; i++) {
      const x = X(i);
      if (o.circular && Math.hypot(x - (o.x0 + o.x1) / 2, y - (o.y0 + o.y1) / 2) >= (o.x1 - o.x0) / 2 - inset) continue;
      free[j * w + i] = x > o.x0 + inset && x < o.x1 - inset && y > o.y0 + inset && y < o.y1 - inset ? 1 : 0;
    }
  }
  const kill = (x0, y0, x1, y1, hit) => {
    const i0 = Math.max(0, Math.floor((x0 - o.x0) / step));
    const i1 = Math.min(w - 1, Math.ceil((x1 - o.x0) / step));
    const j0 = Math.max(0, Math.floor((y0 - o.y0) / step));
    const j1 = Math.min(h - 1, Math.ceil((y1 - o.y0) / step));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (free[j * w + i] && hit(X(i), Y(j))) free[j * w + i] = 0;
  };
  for (const s of opts.blocks) {
    kill(Math.min(s.x1, s.x2) - s.radius, Math.min(s.y1, s.y2) - s.radius, Math.max(s.x1, s.x2) + s.radius, Math.max(s.y1, s.y2) + s.radius, (x, y) => {
      const dx = s.x2 - s.x1, dy = s.y2 - s.y1, len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, ((x - s.x1) * dx + (y - s.y1) * dy) / len2)) : 0;
      return Math.hypot(x - s.x1 - t * dx, y - s.y1 - t * dy) < s.radius;
    });
  }
  for (const hole of opts.holes) kill(hole.x - hole.r, hole.y - hole.r, hole.x + hole.r, hole.y + hole.r, (x, y) => Math.hypot(x - hole.x, y - hole.y) < hole.r);
  const comp = new Int32Array(w * h).fill(-1);
  let ncomp = 0;
  const stack = [];
  for (let k = 0; k < w * h; k++) {
    if (!free[k] || comp[k] >= 0) continue;
    comp[k] = ncomp;
    stack.push(k);
    while (stack.length) {
      const q = stack.pop();
      const i = q % w, j = (q - i) / w;
      const nb = [i > 0 ? q - 1 : -1, i + 1 < w ? q + 1 : -1, j > 0 ? q - w : -1, j + 1 < h ? q + w : -1];
      for (const n of nb) if (n >= 0 && free[n] && comp[n] < 0) {
        comp[n] = ncomp;
        stack.push(n);
      }
    }
    ncomp++;
  }
  return opts.vias.map((via) => {
    const i0 = Math.max(0, Math.floor((via.x - via.r - o.x0) / step));
    const i1 = Math.min(w - 1, Math.ceil((via.x + via.r - o.x0) / step));
    const j0 = Math.max(0, Math.floor((via.y - via.r - o.y0) / step));
    const j1 = Math.min(h - 1, Math.ceil((via.y + via.r - o.y0) / step));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (comp[j * w + i] >= 0 && Math.hypot(X(i) - via.x, Y(j) - via.y) <= via.r + step) return comp[j * w + i];
    return -1;
  });
}

// shared/copper-room.ts
var segLen = (t) => Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
var B = 2;
function copperRoom(input, out, vias, reach0) {
  const ru = input.rules;
  const edge = ru.edge ?? 0.3;
  const key = (a, b) => a < b ? `${a}|${b}` : `${b}|${a}`;
  const pairMm = /* @__PURE__ */ new Map();
  for (const p of input.pairClearance ?? []) pairMm.set(key(p.a, p.b), Math.max(pairMm.get(key(p.a, p.b)) ?? 0, p.mm));
  const diffGap = /* @__PURE__ */ new Map();
  for (const d of input.diffPairs ?? []) diffGap.set(key(d.p, d.n), Math.max(ru.clearance, d.gap || 0));
  const clrWide = (net) => Math.max(ru.clearance, input.netRules?.[net]?.clearance ?? 0);
  const clr = (a, b) => {
    if (!b) return clrWide(a);
    const k = key(a, b);
    return Math.max(diffGap.get(k) ?? 0, clrWide(a), clrWide(b), pairMm.get(k) ?? 0);
  };
  const pourNet = new Map((input.pours ?? []).map((p) => [p.layer, p.net]));
  const keepouts = (input.keepouts ?? []).filter((k) => k.tracks !== false);
  const top = input.signal[0], bottom = input.signal[input.signal.length - 1];
  const maxClr = Math.max(clrWide(""), ...Object.values(input.netRules ?? {}).map((r) => r.clearance ?? 0), ...pairMm.values(), ...diffGap.values());
  const buckets = /* @__PURE__ */ new Map();
  const cellsOf = (t, m) => {
    const ks = [];
    const x0 = Math.floor((Math.min(t.x1, t.x2) - m) / B), x1 = Math.floor((Math.max(t.x1, t.x2) + m) / B);
    const y0 = Math.floor((Math.min(t.y1, t.y2) - m) / B), y1 = Math.floor((Math.max(t.y1, t.y2) + m) / B);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) ks.push(`${x},${y}`);
    return ks;
  };
  const index = (i) => {
    for (const k of cellsOf(out[i], out[i].width / 2)) (buckets.get(k) ?? buckets.set(k, /* @__PURE__ */ new Set()).get(k)).add(i);
  };
  const unindex = (i) => {
    for (const k of cellsOf(out[i], out[i].width / 2)) buckets.get(k)?.delete(i);
  };
  out.forEach((_, i) => index(i));
  const near = (s, reach) => {
    const seen = /* @__PURE__ */ new Set();
    for (const k of cellsOf(s, reach)) for (const i of buckets.get(k) ?? []) seen.add(i);
    return seen;
  };
  const room = (s, reach = reach0) => {
    const o = input.outline;
    let half = Math.min(Math.min(s.x1, s.x2) - o.x0, o.x1 - Math.max(s.x1, s.x2), Math.min(s.y1, s.y2) - o.y0, o.y1 - Math.max(s.y1, s.y2)) - edge;
    if (o.circular) {
      const cx2 = (o.x0 + o.x1) / 2, cy2 = (o.y0 + o.y1) / 2;
      half = (o.x1 - o.x0) / 2 - edge - Math.max(Math.hypot(s.x1 - cx2, s.y1 - cy2), Math.hypot(s.x2 - cx2, s.y2 - cy2));
    }
    for (const i of near(s, reach)) {
      const t = out[i];
      if (t.layer !== s.layer || t.net === s.net) continue;
      half = Math.min(half, segSegDist(s, t) - t.width / 2 - clr(s.net, t.net));
    }
    const cx = (s.x1 + s.x2) / 2, cy = (s.y1 + s.y2) / 2, span = segLen(s) / 2 + reach;
    for (const v of vias) {
      if (v.net === s.net || Math.abs(v.x - cx) > span + v.size / 2 || Math.abs(v.y - cy) > span + v.size / 2) continue;
      half = Math.min(half, segSegDist(s, { ...s, x1: v.x, y1: v.y, x2: v.x, y2: v.y }) - v.size / 2 - clr(s.net, v.net));
    }
    for (const p of input.pads) {
      if (!p.drill && s.layer !== (p.back ? bottom : top) || p.net && p.net === s.net) continue;
      if (Math.abs(p.x - cx) > span + p.w / 2 || Math.abs(p.y - cy) > span + p.h / 2) continue;
      half = Math.min(half, segPadDist(p, s.x1, s.y1, s.x2, s.y2) - clr(s.net, p.net));
    }
    for (const k of keepouts) {
      if (k.layers?.length && !k.layers.includes(s.layer)) continue;
      half = Math.min(half, segPolyDist(s.x1, s.y1, s.x2, s.y2, k.points));
    }
    return half;
  };
  const pourIslands = (layer, net) => {
    const holes = [];
    for (const v of vias) if (v.net !== net) holes.push({ x: v.x, y: v.y, r: v.size / 2 + clr(net, v.net) });
    for (const p of input.pads) if (p.net !== net && (p.drill || layer === (p.back ? bottom : top))) holes.push({ x: p.x, y: p.y, r: Math.hypot(p.w, p.h) / 2 + clr(net, p.net) });
    const blocks = out.filter((t) => t.layer === layer && t.net !== net).map((t) => ({ x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2, radius: t.width / 2 + clr(net, t.net) }));
    const points = [...vias.filter((v) => v.net === net).map((v) => ({ x: v.x, y: v.y, r: v.size / 2 })), ...input.pads.filter((p) => p.net === net && (p.drill || layer === (p.back ? bottom : top))).map((p) => ({ x: p.x, y: p.y, r: Math.min(p.w, p.h) / 2 }))];
    return pourGroups({ outline: input.outline, vias: points, blocks, holes, step: 0.25 });
  };
  const keeps = (before, after) => {
    const map = /* @__PURE__ */ new Map();
    for (let k = 0; k < before.length; k++) {
      if (before[k] < 0) continue;
      if (after[k] < 0) return false;
      const m = map.get(before[k]);
      if (m == null) map.set(before[k], after[k]);
      else if (m !== after[k]) return false;
    }
    return true;
  };
  return { clr, maxClr, pourNet, index, unindex, near, room, pourIslands, keeps };
}

// shared/spread.ts
var STEP = 0.05;
var COARSE = 0.15;
var SPARE = 4e-3;
var PROBE = 0.25;
var SPOKE_LEN = 0.55;
var SPOKE_ROOM = 0.4;
var MIN_SEG = 0.05;
var GAIN = 0.05;
var PASSES = 3;
var r3 = (v) => Math.round(v * 1e3) / 1e3;
var segLen2 = (t) => Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
function spreadApart(input, tracks, vias, rules, fixedNets = []) {
  const out = tracks.slice();
  const fixed = new Set(fixedNets);
  const origin = /* @__PURE__ */ new Map();
  const partners = /* @__PURE__ */ new Map();
  const link = (a, b, gap, victim) => {
    const m = partners.get(a) ?? partners.set(a, /* @__PURE__ */ new Map()).get(a);
    const cur = m.get(b);
    if (!cur) m.set(b, { gap, victim });
    else m.set(b, { gap: cur.gap == null || gap == null ? cur.gap ?? gap : Math.max(cur.gap, gap), victim: cur.victim === victim ? victim : "both" });
  };
  for (const r of rules) for (const to of r.to) if (to !== r.net) {
    link(r.net, to, r.gap, "me");
    link(to, r.net, r.gap, "them");
  }
  const empty = { tracks, origin, moved: 0, before: 0, after: 0 };
  if (!partners.size || !out.length) return empty;
  for (const d of input.diffPairs ?? []) {
    fixed.add(d.p);
    fixed.add(d.n);
  }
  const maxW = Math.max(...out.map((t) => t.width));
  const maxTrigger = Math.max(3 * maxW, ...rules.map((r) => r.gap ?? 0));
  const cr = copperRoom(input, out, vias, 0);
  const reach = maxW / 2 + cr.maxClr + 0.1;
  const slack = (s) => cr.room(s, reach) - s.width / 2;
  const top = input.signal[0], bottom = input.signal[input.signal.length - 1];
  const pourNets = /* @__PURE__ */ new Set([...(input.pours ?? []).map((p) => p.net), ...input.planeNets ?? []]);
  const spokes = input.pads.filter((p) => pourNets.has(p.net)).flatMap((p) => {
    const hw = p.w / 2, hh = p.h / 2;
    const axis = (x1, y1, x2, y2) => ({ net: p.net, face: p.drill ? void 0 : p.back ? bottom : top, x1, y1, x2, y2, width: 0, layer: "" });
    return [axis(p.x + hw, p.y, p.x + hw + SPOKE_LEN, p.y), axis(p.x - hw, p.y, p.x - hw - SPOKE_LEN, p.y), axis(p.x, p.y + hh, p.x, p.y + hh + SPOKE_LEN), axis(p.x, p.y - hh, p.x, p.y - hh - SPOKE_LEN)];
  });
  const spokeGaps = (ts) => {
    const gaps = /* @__PURE__ */ new Map();
    for (const t of ts) {
      const m = t.width / 2 + SPOKE_ROOM;
      spokes.forEach((k, i) => {
        if (k.face && t.layer !== k.face || k.net === t.net) return;
        if (Math.max(t.x1, t.x2) + m < Math.min(k.x1, k.x2) || Math.min(t.x1, t.x2) - m > Math.max(k.x1, k.x2) || Math.max(t.y1, t.y2) + m < Math.min(k.y1, k.y2) || Math.min(t.y1, t.y2) - m > Math.max(k.y1, k.y2)) return;
        const g = Math.min(SPOKE_ROOM, segSegDist(t, k) - t.width / 2);
        if (g < SPOKE_ROOM) gaps.set(i, Math.min(gaps.get(i) ?? SPOKE_ROOM, g));
      });
    }
    return gaps;
  };
  const trigger = (a, wa, b, wb) => {
    const p = partners.get(a)?.get(b);
    if (!p) return -1;
    if (p.gap != null) return p.gap;
    return p.victim === "me" ? 3 * wa : p.victim === "them" ? 3 * wb : 3 * Math.max(wa, wb);
  };
  const coupled = (s, onlyVictim = false, skip, depth = !onlyVictim, pool) => {
    const mine = partners.get(s.net);
    if (!mine) return 0;
    const near = [];
    for (const i of pool ?? cr.near(s, maxTrigger + maxW)) {
      if (skip?.has(i)) continue;
      const t = out[i];
      if (t.layer !== s.layer || !mine.has(t.net)) continue;
      const p = mine.get(t.net);
      if (onlyVictim && p.victim === "them") continue;
      const g = onlyVictim ? p.gap ?? 3 * s.width : trigger(s.net, s.width, t.net, t.width);
      if (segSegDist(s, t) - t.width / 2 - s.width / 2 > g) continue;
      near.push({ t, g });
    }
    if (!near.length) return 0;
    const len = segLen2(s);
    const n = Math.max(1, Math.ceil(len / PROBE));
    let c = 0;
    for (let k = 0; k < n; k++) {
      const x = s.x1 + (s.x2 - s.x1) * (k + 0.5) / n, y = s.y1 + (s.y2 - s.y1) * (k + 0.5) / n;
      let worst = -1;
      for (const { t, g } of near) {
        const gap = segPointDist(x, y, t.x1, t.y1, t.x2, t.y2) - t.width / 2 - s.width / 2;
        if (gap <= g) worst = Math.max(worst, g > 0 ? (g - gap) / g : 1);
      }
      if (worst >= 0) c += len / n * (depth ? 1 + worst : 1);
    }
    return c;
  };
  const total = () => out.reduce((sum, t) => sum + coupled(t, true), 0);
  const before = total();
  if (before <= 0) return { ...empty, before };
  const same = (ax, ay, bx, by) => Math.abs(ax - bx) < 1e-3 && Math.abs(ay - by) < 1e-3;
  const at = (x, y, s) => ({ ...s, x1: x, y1: y, x2: x, y2: y, width: 0 });
  const endsAt = (x, y, s, self) => {
    const hits = [];
    for (const i of cr.near(at(x, y, s), 0.01)) {
      if (i === self) continue;
      const t = out[i];
      if (t.net !== s.net || t.layer !== s.layer) continue;
      if (same(t.x1, t.y1, x, y) || same(t.x2, t.y2, x, y)) hits.push(i);
    }
    return hits;
  };
  const pinned = (x, y, s) => {
    for (const v of vias) if (v.net === s.net && same(v.x, v.y, x, y)) return true;
    for (const p of input.pads) {
      if (p.net !== s.net || !p.drill && s.layer !== (p.back ? bottom : top)) continue;
      if (Math.abs(x - p.x) <= p.w / 2 + 1e-3 && Math.abs(y - p.y) <= p.h / 2 + 1e-3) return true;
    }
    return false;
  };
  const tapped = (s, self) => {
    for (const i of cr.near(s, 0.01)) {
      if (self.includes(i)) continue;
      const t = out[i];
      if (t.net !== s.net || t.layer !== s.layer) continue;
      for (const [x, y] of [[t.x1, t.y1], [t.x2, t.y2]]) {
        if (same(x, y, s.x1, s.y1) || same(x, y, s.x2, s.y2)) continue;
        if (segPointDist(x, y, s.x1, s.y1, s.x2, s.y2) < 2e-3) return true;
      }
    }
    for (const v of vias) {
      if (v.net !== s.net || same(v.x, v.y, s.x1, s.y1) || same(v.x, v.y, s.x2, s.y2)) continue;
      if (segPointDist(v.x, v.y, s.x1, s.y1, s.x2, s.y2) < 2e-3) return true;
    }
    return false;
  };
  const neighbour = (i, x, y) => {
    const s = out[i];
    if (pinned(x, y, s)) return null;
    const hits = endsAt(x, y, s, i);
    if (hits.length !== 1) return null;
    const j = hits[0], t = out[j];
    const farAt1 = same(t.x2, t.y2, x, y);
    const fx = farAt1 ? t.x1 : t.x2, fy = farAt1 ? t.y1 : t.y2;
    const L = Math.hypot(x - fx, y - fy);
    if (L < 1e-6) return null;
    return { j, fx, fy, ux: (x - fx) / L, uy: (y - fy) / L, L, farAt1 };
  };
  let moved = 0;
  const pourOf = (layer) => cr.pourNet.get(layer);
  const islands = /* @__PURE__ */ new Map();
  const strict = /* @__PURE__ */ new Set();
  const log = [];
  const restore = (group, prev) => {
    for (const k of group) cr.unindex(k);
    group.forEach((k, n) => {
      out[k] = prev[n];
    });
    for (const k of group) cr.index(k);
  };
  const tryMove = (i) => {
    const s = out[i];
    if (fixed.has(s.net) || !partners.has(s.net)) return false;
    const len = segLen2(s);
    if (len < MIN_SEG) return false;
    const a = neighbour(i, s.x1, s.y1), b = neighbour(i, s.x2, s.y2);
    if (!a || !b || a.j === b.j) return false;
    const dx = (s.x2 - s.x1) / len, dy = (s.y2 - s.y1) / len;
    const nx = -dy, ny = dx;
    const ca = a.ux * nx + a.uy * ny, cb = b.ux * nx + b.uy * ny;
    if (Math.abs(ca) < 0.5 || Math.abs(cb) < 0.5) return false;
    const ta = out[a.j], tb = out[b.j];
    const group = [i, a.j, b.j];
    if (tapped(s, group) || tapped(ta, group) || tapped(tb, group)) return false;
    const skip = new Set(group);
    const cost0 = coupled(s, false, skip) + coupled(ta, false, skip) + coupled(tb, false, skip);
    if (cost0 <= 0) return false;
    for (const k of group) cr.unindex(k);
    const old = { s: slack(s), a: slack(ta), b: slack(tb) };
    const spoke0 = spokes.length ? spokeGaps([s, ta, tb]) : null;
    let best = null;
    const maxShift = Math.min(1.5, maxTrigger + maxW);
    const box = { ...s, x1: Math.min(s.x1, s.x2, ta.x1, ta.x2, tb.x1, tb.x2), y1: Math.min(s.y1, s.y2, ta.y1, ta.y2, tb.y1, tb.y2), x2: Math.max(s.x1, s.x2, ta.x1, ta.x2, tb.x1, tb.x2), y2: Math.max(s.y1, s.y2, ta.y1, ta.y2, tb.y1, tb.y2) };
    const pool = [...cr.near(box, maxShift * 1.5 + maxTrigger + maxW)].filter((k) => out[k].layer === s.layer && partners.get(s.net).has(out[k].net));
    const tried = /* @__PURE__ */ new Set();
    const tryAt = (d) => {
      const key = Math.round(d / STEP);
      if (tried.has(key) || Math.abs(d) < STEP - 1e-9 || Math.abs(d) > maxShift + 1e-9) return;
      tried.add(key);
      const p1 = { x: r3(s.x1 + a.ux * d / ca), y: r3(s.y1 + a.uy * d / ca) };
      const p2 = { x: r3(s.x2 + b.ux * d / cb), y: r3(s.y2 + b.uy * d / cb) };
      if ((p1.x - a.fx) * a.ux + (p1.y - a.fy) * a.uy < MIN_SEG || (p2.x - b.fx) * b.ux + (p2.y - b.fy) * b.uy < MIN_SEG) return;
      if ((p2.x - p1.x) * dx + (p2.y - p1.y) * dy < MIN_SEG) return;
      const s2 = { ...s, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
      const a2 = a.farAt1 ? { ...ta, x2: p1.x, y2: p1.y } : { ...ta, x1: p1.x, y1: p1.y };
      const b2 = b.farAt1 ? { ...tb, x2: p2.x, y2: p2.y } : { ...tb, x1: p2.x, y1: p2.y };
      const cost = coupled(s2, false, void 0, true, pool) + coupled(a2, false, void 0, true, pool) + coupled(b2, false, void 0, true, pool);
      if (cost > cost0 - GAIN) return;
      if (best && (cost > best.cost + 1e-9 || cost > best.cost - 1e-9 && Math.abs(d) >= Math.abs(best.d))) return;
      if (slack(s2) < Math.min(SPARE, old.s) || slack(a2) < Math.min(SPARE, old.a) || slack(b2) < Math.min(SPARE, old.b)) return;
      if (spoke0 && [...spokeGaps([s2, a2, b2])].some(([k, g]) => g < (spoke0.get(k) ?? SPOKE_ROOM) - 1e-6)) return;
      best = { cost, d, s2, a2, b2 };
    };
    for (let m = COARSE; m <= maxShift + 1e-9 && !(best && best.cost <= 1e-9); m += COARSE) {
      tryAt(m);
      tryAt(-m);
    }
    const near0 = best ? best.d : 0;
    for (let k = -2; k <= 2; k++) for (const sign of near0 ? [Math.sign(near0)] : [1, -1]) tryAt(near0 ? near0 + k * STEP : sign * (COARSE + k * STEP));
    const put = (k, t) => {
      origin.set(t, origin.get(out[k]) ?? out[k]);
      out[k] = t;
    };
    if (best) {
      const prev = [s, ta, tb];
      const pn = pourOf(s.layer);
      const guard = pn != null && pn !== s.net;
      if (guard && !islands.has(s.layer)) {
        for (const k of group) cr.index(k);
        islands.set(s.layer, cr.pourIslands(s.layer, pn));
        for (const k of group) cr.unindex(k);
      }
      put(i, best.s2);
      put(a.j, best.a2);
      put(b.j, best.b2);
      for (const k of group) cr.index(k);
      if (guard && strict.has(s.layer) && !cr.keeps(islands.get(s.layer), cr.pourIslands(s.layer, pn))) {
        restore(group, prev);
        return false;
      }
      if (guard && !strict.has(s.layer)) log.push({ layer: s.layer, group, prev });
      moved += 1;
      return true;
    }
    for (const k of group) cr.index(k);
    return false;
  };
  const passes = (layer) => {
    for (let pass = 0; pass < PASSES; pass++) {
      const order = out.map((t, i) => ({ i, c: partners.has(t.net) && !fixed.has(t.net) && (!layer || t.layer === layer) ? coupled(t) : 0 })).filter((x) => x.c > 0).sort((p, q) => q.c - p.c || p.i - q.i);
      let any = false;
      for (const { i } of order) if (tryMove(i)) any = true;
      if (!any) break;
    }
  };
  passes();
  for (const [layer, was] of islands) {
    if (cr.keeps(was, cr.pourIslands(layer, pourOf(layer)))) continue;
    const mine = log.filter((m) => m.layer === layer);
    for (let k = mine.length - 1; k >= 0; k--) restore(mine[k].group, mine[k].prev);
    moved -= mine.length;
    strict.add(layer);
    passes(layer);
  }
  if (!moved) return { ...empty, before, after: before };
  return { tracks: out, origin, moved, before, after: total() };
}

// shared/footprint-pose.ts
function rotXY(x, y, rot) {
  if (rot === 90) return { x: -y, y: x };
  if (rot === 180) return { x: -x, y: -y };
  if (rot === 270) return { x: y, y: -x };
  return { x, y };
}

// shared/placement-clearance.ts
function requiredPadClearance(input, a, b) {
  let need = input.rules.clearance;
  if (a !== b) {
    need = Math.max(need, input.netRules?.[a]?.clearance ?? 0, input.netRules?.[b]?.clearance ?? 0);
    for (const pair of input.pairClearance ?? [])
      if (pair.a === a && pair.b === b || pair.a === b && pair.b === a) need = Math.max(need, pair.mm);
  }
  return need;
}

// shared/mobile-parts.ts
var ROUTE_CAP = 12;
var ROUND_CAP = 4;
var MIN_BUDGET_MS = 200;
var MIN_TRIAL_MS = 50;
function movedPad(pad, n) {
  if (!n.dRot && !n.flip) return { ...pad, x: pad.x + n.dx, y: pad.y + n.dy };
  const dRot = n.dRot ?? 0;
  const ox = n.ox ?? pad.x;
  const oy = n.oy ?? pad.y;
  const q = rotXY(pad.x - ox, pad.y - oy, dRot);
  const swap = dRot === 90 || dRot === 270;
  const next = {
    ...pad,
    x: ox + n.dx + q.x,
    y: oy + n.dy + q.y,
    ...pad.w != null && pad.h != null && swap ? { w: pad.h, h: pad.w } : {}
  };
  if (pad.oval && dRot) {
    const axis = rotXY(pad.oval.dx, pad.oval.dy, dRot);
    next.oval = { ...pad.oval, dx: axis.x, dy: axis.y };
  }
  if (pad.trapezoid && dRot) next.trapezoid = pad.trapezoid.map((p) => rotXY(p.x, p.y, dRot));
  if (pad.oriented && dRot) {
    const axis = (pad.oriented.degrees % 90 + 90) % 90 === 0;
    next.oriented = axis ? { ...pad.oriented, ...swap ? { w: pad.oriented.h, h: pad.oriented.w } : {}, degrees: 0 } : { ...pad.oriented, degrees: (pad.oriented.degrees + dRot) % 360 };
  }
  if (n.flip && !pad.drill) {
    if (pad.back) delete next.back;
    else next.back = true;
  }
  return next;
}
function nudgesFor(parts, poses) {
  const byRef = new Map(parts.map((p) => [p.ref, p]));
  const out = [];
  for (const pose of poses) {
    const part = byRef.get(pose.ref);
    if (!part || part.fixed) continue;
    const dRot = (pose.rot - part.rot + 360) % 360;
    const dx = pose.x - part.x;
    const dy = pose.y - part.y;
    if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9 && !dRot && !pose.flip) continue;
    out.push({
      ref: part.ref,
      dx,
      dy,
      ox: part.x,
      oy: part.y,
      ...dRot ? { dRot } : {},
      ...pose.flip ? { flip: true } : {}
    });
  }
  return out;
}
function addRot(rot, delta) {
  return (rot + delta) % 360;
}
function segPointDist2(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0;
  return Math.hypot(px - x1 - t * dx, py - y1 - t * dy);
}
function padKey(pad) {
  return `${pad.ref ?? ""}.${pad.num ?? ""}`;
}
function blockingParts(input, result, parts) {
  const free = parts.filter((part) => !part.fixed);
  if (!free.length || !result.unrouted.length) return [];
  const byRef = /* @__PURE__ */ new Map();
  for (const pad of input.pads) {
    if (!pad.ref) continue;
    const list = byRef.get(pad.ref) ?? [];
    list.push(pad);
    byRef.set(pad.ref, list);
  }
  const padByKey = new Map(input.pads.map((pad) => [padKey(pad), pad]));
  const chosen = /* @__PURE__ */ new Set();
  for (const open of result.unrouted) {
    const pad = padByKey.get(open.pad);
    const owner = free.find((part) => open.pad.startsWith(part.ref + "."));
    if (owner) chosen.add(owner.ref);
    if (!pad) continue;
    const others = input.pads.filter((other) => other.net === open.net && padKey(other) !== open.pad);
    others.sort((a, b) => Math.hypot(a.x - pad.x, a.y - pad.y) - Math.hypot(b.x - pad.x, b.y - pad.y));
    for (const part of free) {
      if (chosen.has(part.ref)) continue;
      for (const land of byRef.get(part.ref) ?? []) {
        const reach = 1.5 + Math.max(land.w, land.h) / 2;
        const shoulder = 3.5 + Math.max(land.w, land.h) / 2;
        if (Math.hypot(land.x - pad.x, land.y - pad.y) <= shoulder) {
          chosen.add(part.ref);
          break;
        }
        if (others.slice(0, 8).some((other) => segPointDist2(land.x, land.y, pad.x, pad.y, other.x, other.y) <= reach)) {
          chosen.add(part.ref);
          break;
        }
      }
    }
  }
  const clusters = new Set(free.filter((part) => chosen.has(part.ref) && part.cluster).map((part) => part.cluster));
  for (const part of free) if (part.cluster && clusters.has(part.cluster)) chosen.add(part.ref);
  return free.filter((part) => chosen.has(part.ref)).sort((a, b) => a.ref.localeCompare(b.ref));
}
function dedupeSites(sites) {
  const out = [];
  for (const site of sites) {
    if (out.some((have) => Math.hypot(have.x - site.x, have.y - site.y) < 0.05)) continue;
    out.push(site);
  }
  return out;
}
function mobileSites(part, input, result) {
  const perp = [];
  const axial = [];
  const padByKey = new Map(input.pads.map((pad) => [padKey(pad), pad]));
  for (const open of result.unrouted) {
    const pad = padByKey.get(open.pad);
    if (!pad) continue;
    const others = input.pads.filter((other) => other.net === open.net && padKey(other) !== open.pad);
    const far = others.sort((a, b) => Math.hypot(b.x - pad.x, b.y - pad.y) - Math.hypot(a.x - pad.x, a.y - pad.y))[0];
    const alongX = !far || Math.abs(far.x - pad.x) >= Math.abs(far.y - pad.y);
    const sign = alongX ? Math.sign(part.x - pad.x) || 1 : Math.sign(part.y - pad.y) || 1;
    for (const step of [3, 6]) {
      if (alongX) {
        perp.push({ x: part.x, y: part.y + step }, { x: part.x, y: part.y - step });
        axial.push({ x: part.x + sign * step, y: part.y }, { x: part.x - sign * step, y: part.y });
      } else {
        perp.push({ x: part.x + step, y: part.y }, { x: part.x - step, y: part.y });
        axial.push({ x: part.x, y: part.y + sign * step }, { x: part.x, y: part.y - sign * step });
      }
    }
  }
  const box = input.outline;
  const inset = 3;
  const corners = [
    { x: box.x0 + inset, y: box.y0 + inset },
    { x: box.x0 + inset, y: box.y1 - inset },
    { x: box.x1 - inset, y: box.y0 + inset },
    { x: box.x1 - inset, y: box.y1 - inset }
  ];
  return dedupeSites([...perp, ...corners, ...axial]).filter((site) => Math.hypot(site.x - part.x, site.y - part.y) > 0.5);
}
function separated(a, b, clearance) {
  const gapX = Math.max(a.x - a.w / 2, b.x - b.w / 2) - Math.min(a.x + a.w / 2, b.x + b.w / 2);
  const gapY = Math.max(a.y - a.h / 2, b.y - b.h / 2) - Math.min(a.y + a.h / 2, b.y + b.h / 2);
  if (gapX > 0 && gapY > 0) return Math.hypot(gapX, gapY) >= clearance - 1e-9;
  if (gapX > 0) return gapX >= clearance - 1e-9;
  if (gapY > 0) return gapY >= clearance - 1e-9;
  return false;
}
function fixedIntact(before, after, parts) {
  const fixed = new Set(parts.filter((part) => part.fixed).map((part) => part.ref));
  const stamp = (pads) => pads.filter((pad) => pad.ref && fixed.has(pad.ref)).map((pad) => JSON.stringify([pad.ref, pad.num, pad.x, pad.y, pad.w, pad.h, pad.back ?? false, pad.drill ?? 0, pad.trapezoid ?? null])).sort().join("|");
  return stamp(before) === stamp(after);
}
function mobilePoseLegal(input, parts, poses) {
  if (!poses.length) return false;
  if (poses.some((pose) => parts.find((part) => part.ref === pose.ref)?.fixed)) return false;
  const nudges = nudgesFor(parts, poses);
  if (!nudges.length) return false;
  const byRef = new Map(nudges.map((nudge) => [nudge.ref, nudge]));
  const pads = input.pads.map((pad) => pad.ref && byRef.has(pad.ref) ? movedPad(pad, byRef.get(pad.ref)) : pad);
  if (!fixedIntact(input.pads, pads, parts)) return false;
  const edge = input.rules.edge ?? 0;
  const box = input.outline;
  const movedRefs = new Set(nudges.map((nudge) => nudge.ref));
  const moved = pads.filter((pad) => pad.ref && movedRefs.has(pad.ref));
  for (const pad of moved) {
    if (pad.x - pad.w / 2 < box.x0 + edge - 1e-9) return false;
    if (pad.y - pad.h / 2 < box.y0 + edge - 1e-9) return false;
    if (pad.x + pad.w / 2 > box.x1 - edge + 1e-9) return false;
    if (pad.y + pad.h / 2 > box.y1 - edge + 1e-9) return false;
    for (const other of pads) {
      if (other.ref === pad.ref) continue;
      if (!separated(pad, other, requiredPadClearance(input, pad.net, other.net))) return false;
    }
  }
  return true;
}
function wireLength(result) {
  return result.tracks.reduce((sum, track) => sum + Math.hypot(track.x2 - track.x1, track.y2 - track.y1), 0);
}
function layerCount(result) {
  return new Set(result.tracks.map((track) => track.layer)).size;
}
function mobileBetter(next, incumbent, hard) {
  if (hard(next) > 0) return false;
  if (hard(incumbent) > 0 && next.stats.routed >= incumbent.stats.routed) return true;
  if (next.stats.routed !== incumbent.stats.routed) return next.stats.routed > incumbent.stats.routed;
  const congestion = (result) => (result.stats.failedSearches ?? 0) + (result.stats.walledIn ?? 0);
  if (congestion(next) !== congestion(incumbent)) return congestion(next) < congestion(incumbent);
  const wires = wireLength(next) - wireLength(incumbent);
  if (Math.abs(wires) > 0.05) return wires < 0;
  if (next.vias.length !== incumbent.vias.length) return next.vias.length < incumbent.vias.length;
  if (layerCount(next) !== layerCount(incumbent)) return layerCount(next) < layerCount(incumbent);
  return false;
}
function candidates(blockers, input, result) {
  const out = [];
  const sitesOf = new Map(blockers.map((part) => [part.ref, mobileSites(part, input, result)]));
  const groups = /* @__PURE__ */ new Map();
  for (const part of blockers) {
    if (!part.cluster) continue;
    const group = groups.get(part.cluster) ?? [];
    group.push(part);
    groups.set(part.cluster, group);
  }
  const poseAt = (part, x, y, rot, flip = false) => ({ ref: part.ref, x, y, rot, ...flip ? { flip: true } : {} });
  const ownsOpen = new Set(result.unrouted.map((open) => open.pad.split(".")[0]));
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const anchor = group[0];
    for (const site of sitesOf.get(anchor.ref) ?? []) {
      for (const delta of [90, 180, 270]) {
        out.push(group.map((part) => poseAt(
          part,
          part.x + (site.x - anchor.x),
          part.y + (site.y - anchor.y),
          addRot(part.rot, delta)
        )));
      }
    }
  }
  for (const part of blockers) {
    if (part.canFlip && ownsOpen.has(part.ref)) out.push([poseAt(part, part.x, part.y, part.rot, true)]);
  }
  const swappable = blockers.filter((part) => part.swapPins);
  const sameRole = swappable.some((part) => part.equivalent);
  if (sameRole) {
    for (let i = 0; i < swappable.length; i++) {
      for (let j = i + 1; j < swappable.length; j++) {
        const a = swappable[i], b = swappable[j];
        if (!a.equivalent || a.equivalent !== b.equivalent) continue;
        out.push([poseAt(a, b.x, b.y, b.rot), poseAt(b, a.x, a.y, a.rot)]);
      }
    }
  }
  for (const part of blockers) {
    for (const site of sitesOf.get(part.ref) ?? []) {
      for (const delta of [90, 180, 270]) {
        out.push([poseAt(part, site.x, site.y, addRot(part.rot, delta))]);
      }
    }
  }
  for (const part of blockers) if (part.canFlip) out.push([poseAt(part, part.x, part.y, part.rot, true)]);
  for (const part of swappable) out.push([poseAt(part, part.x, part.y, addRot(part.rot, 180))]);
  for (let i = 0; i < swappable.length; i++) {
    for (let j = i + 1; j < swappable.length; j++) {
      const a = swappable[i], b = swappable[j];
      if (sameRole && (!a.equivalent || a.equivalent !== b.equivalent)) continue;
      out.push([poseAt(a, b.x, b.y, b.rot), poseAt(b, a.x, a.y, a.rot)]);
    }
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const anchor = group[0];
    for (const site of sitesOf.get(anchor.ref) ?? []) {
      out.push(group.map((part) => poseAt(part, part.x + (site.x - anchor.x), part.y + (site.y - anchor.y), part.rot)));
    }
  }
  for (const part of blockers) {
    for (const delta of [90, 180, 270]) out.push([poseAt(part, part.x, part.y, addRot(part.rot, delta))]);
  }
  for (const part of blockers) {
    for (const site of sitesOf.get(part.ref) ?? []) out.push([poseAt(part, site.x, site.y, part.rot)]);
  }
  return out;
}
function padSignature(pads, refs) {
  return pads.filter((pad) => pad.ref && refs.has(pad.ref)).map((pad) => [pad.ref, pad.num, pad.x.toFixed(4), pad.y.toFixed(4), pad.w.toFixed(4), pad.h.toFixed(4), pad.back ? 1 : 0].join(",")).join(";");
}
function sideOf(part) {
  return part.side === "back" ? "back" : "front";
}
function poseParts(parts, poses) {
  const byRef = new Map(poses.map((pose) => [pose.ref, pose]));
  return parts.map((part) => {
    const pose = byRef.get(part.ref);
    if (!pose || part.fixed) return part;
    const side = pose.flip ? sideOf(part) === "back" ? "front" : "back" : sideOf(part);
    return { ...part, x: pose.x, y: pose.y, rot: pose.rot, side };
  });
}
function absolutePoses(origin, current) {
  const now = new Map(current.map((part) => [part.ref, part]));
  const poses = [];
  for (const part of origin) {
    const next = now.get(part.ref);
    if (!next || part.fixed) continue;
    const flip = sideOf(next) !== sideOf(part);
    if (Math.abs(next.x - part.x) < 1e-9 && Math.abs(next.y - part.y) < 1e-9 && next.rot === part.rot && !flip) continue;
    poses.push({ ref: part.ref, x: next.x, y: next.y, rot: next.rot, ...flip ? { flip: true } : {} });
  }
  return poses;
}
function padsFromOrigin(input, origin, current) {
  const nudges = nudgesFor(origin, absolutePoses(origin, current));
  const byRef = new Map(nudges.map((nudge) => [nudge.ref, nudge]));
  return input.pads.map((pad) => pad.ref && byRef.has(pad.ref) ? movedPad(pad, byRef.get(pad.ref)) : { ...pad });
}
function searchMobileParts(input, baseline, parts, options, route, budgetMs, hard = () => 0) {
  const empty = { accepted: false, nudges: [], rejected: 0, rounds: 0 };
  if (!(budgetMs >= MIN_BUDGET_MS) || !baseline.unrouted.length) return empty;
  const origin = parts.map((part) => ({ ...part }));
  let currentParts = origin.map((part) => ({ ...part }));
  let currentInput = input;
  let incumbent = baseline;
  let winnerResult;
  let rejected = 0;
  let rounds = 0;
  const seen = /* @__PURE__ */ new Set();
  const started = performance.now();
  const trialOptions = {
    ...options,
    mobileParts: void 0,
    commitMobileParts: false,
    tryPartNudge: false,
    allowPartNudge: false,
    tryExtraLayers: false,
    escalate: false,
    resume: void 0,
    onPass: void 0,
    onProgress: void 0,
    debug: void 0
  };
  for (let round = 0; round < ROUND_CAP; round++) {
    const remain = budgetMs - (performance.now() - started);
    if (remain < (round === 0 ? MIN_BUDGET_MS : MIN_TRIAL_MS)) break;
    const blockers = blockingParts(currentInput, incumbent, currentParts);
    if (!blockers.length || !incumbent.unrouted.length) break;
    rounds++;
    const beforeRouted = incumbent.stats.routed;
    const beforeBlockers = blockers.length;
    const roundParts = currentParts;
    let routed = 0;
    let roundPoses;
    for (const poses2 of candidates(blockers, currentInput, incumbent)) {
      if (routed >= ROUTE_CAP) break;
      const left = budgetMs - (performance.now() - started);
      if (left < MIN_TRIAL_MS) break;
      if (!mobilePoseLegal(currentInput, roundParts, poses2)) {
        rejected++;
        continue;
      }
      const nudges2 = nudgesFor(roundParts, poses2);
      const byRef = new Map(nudges2.map((nudge) => [nudge.ref, nudge]));
      const pads = currentInput.pads.map((pad) => pad.ref && byRef.has(pad.ref) ? movedPad(pad, byRef.get(pad.ref)) : { ...pad });
      const signature = padSignature(pads, new Set(roundParts.filter((part) => !part.fixed).map((part) => part.ref)));
      if (seen.has(signature)) {
        rejected++;
        continue;
      }
      seen.add(signature);
      const trial = route({ ...currentInput, pads }, { ...trialOptions, deadlineMs: Math.min(1500, left) });
      routed++;
      if (trial.stats.timedOut || !mobileBetter(trial, incumbent, hard)) {
        rejected++;
        continue;
      }
      incumbent = trial;
      winnerResult = trial;
      roundPoses = poses2;
    }
    if (!roundPoses || !winnerResult) break;
    currentParts = poseParts(roundParts, roundPoses);
    currentInput = { ...input, pads: padsFromOrigin(input, origin, currentParts) };
    if (!incumbent.unrouted.length) break;
    const opened = incumbent.stats.routed > beforeRouted;
    const fewer = blockingParts(currentInput, incumbent, currentParts).length < beforeBlockers;
    if (!opened && !fewer) break;
  }
  if (!winnerResult) return { accepted: false, nudges: [], rejected, rounds };
  const won = winnerResult;
  const poses = absolutePoses(origin, currentParts);
  const nudges = nudgesFor(origin, poses);
  if (!nudges.length) return { accepted: false, nudges: [], rejected, rounds };
  const ms = performance.now() - started;
  const applied = nudges.map((nudge) => ({
    ...nudge,
    routed: won.stats.routed,
    connections: won.stats.connections,
    open: won.unrouted.length,
    would_finish: won.unrouted.length === 0,
    timed_out: false,
    ms,
    applied: true,
    method: "full"
  }));
  return { accepted: true, nudges: applied, rejected, rounds, result: winnerResult };
}

// shared/router2-complete.ts
function extraSignalLayers(signal, extra) {
  const used = new Set(signal);
  const add = [];
  for (let i = 1; add.length < extra && i <= MAX_COPPER - 2; i++) {
    const name = `In${i}.Cu`;
    if (used.has(name)) continue;
    add.push(name);
    used.add(name);
  }
  const out = signal.slice();
  out.splice(Math.max(1, out.length - 1), 0, ...add);
  return out;
}

// shared/router2.ts
function padDist(p, x, y) {
  if (p.trapezoid) return polyDist(x - p.x, y - p.y, p.trapezoid);
  if (p.shape === "circle") return Math.max(0, Math.hypot(x - p.x, y - p.y) - p.w / 2);
  const radius = padRadius(p);
  const dx = Math.max(0, Math.abs(x - p.x) - (p.w / 2 - radius));
  const dy = Math.max(0, Math.abs(y - p.y) - (p.h / 2 - radius));
  return Math.max(0, Math.hypot(dx, dy) - radius);
}
function segPadDist(p, x1, y1, x2, y2) {
  if (p.trapezoid) return segPolyDist(x1 - p.x, y1 - p.y, x2 - p.x, y2 - p.y, p.trapezoid);
  if (p.shape === "circle") return Math.max(0, segPointDist(p.x, p.y, x1, y1, x2, y2) - p.w / 2);
  const radius = padRadius(p);
  const bx0 = p.x - p.w / 2 + radius, bx1 = p.x + p.w / 2 - radius;
  const by0 = p.y - p.h / 2 + radius, by1 = p.y + p.h / 2 - radius;
  if (segHitsBox(x1, y1, x2, y2, bx0, by0, bx1, by1)) return 0;
  return Math.min(
    padDist(p, x1, y1),
    padDist(p, x2, y2),
    Math.max(0, Math.min(
      segPointDist(bx0, by0, x1, y1, x2, y2),
      segPointDist(bx1, by0, x1, y1, x2, y2),
      segPointDist(bx0, by1, x1, y1, x2, y2),
      segPointDist(bx1, by1, x1, y1, x2, y2)
    ) - radius)
  );
}
function segPointDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0;
  return Math.hypot(px - x1 - t * dx, py - y1 - t * dy);
}
function segHitsBox(x1, y1, x2, y2, bx0, by0, bx1, by1) {
  let t0 = 0, t1 = 1;
  const dx = x2 - x1, dy = y2 - y1;
  const clip = (p, q) => {
    if (p === 0) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return clip(-dx, x1 - bx0) && clip(dx, bx1 - x1) && clip(-dy, y1 - by0) && clip(dy, by1 - y1);
}
function segSegDist(a, b) {
  const d = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const d1 = d(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1), d2 = d(a.x1, a.y1, a.x2, a.y2, b.x2, b.y2);
  const d3 = d(b.x1, b.y1, b.x2, b.y2, a.x1, a.y1), d4 = d(b.x1, b.y1, b.x2, b.y2, a.x2, a.y2);
  if ((d1 > 0 && d2 < 0 || d1 < 0 && d2 > 0) && (d3 > 0 && d4 < 0 || d3 < 0 && d4 > 0)) return 0;
  return Math.min(
    segPointDist(b.x1, b.y1, a.x1, a.y1, a.x2, a.y2),
    segPointDist(b.x2, b.y2, a.x1, a.y1, a.x2, a.y2),
    segPointDist(a.x1, a.y1, b.x1, b.y1, b.x2, b.y2),
    segPointDist(a.x2, a.y2, b.x1, b.y1, b.x2, b.y2)
  );
}
function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if (a.y > y !== b.y > y && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
function polyDist(x, y, pts) {
  if (pointInPoly(x, y, pts)) return 0;
  let d = Infinity;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) d = Math.min(d, segPointDist(x, y, pts[j].x, pts[j].y, pts[i].x, pts[i].y));
  return d;
}
function segPolyDist(x1, y1, x2, y2, pts) {
  if (pointInPoly(x1, y1, pts) || pointInPoly(x2, y2, pts)) return 0;
  const a = { net: "", x1, y1, x2, y2, width: 0, layer: "" };
  let d = Infinity;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) d = Math.min(d, segSegDist(a, { net: "", x1: pts[j].x, y1: pts[j].y, x2: pts[i].x, y2: pts[i].y, width: 0, layer: "" }));
  return d;
}
function keepoutViolations(result, keepouts, signal) {
  const out = [];
  for (const k of keepouts) {
    if (k.points.length < 3) continue;
    const layers = k.layers?.length ? k.layers : signal;
    if (k.tracks !== false) for (const t of result.tracks) {
      if (layers.includes(t.layer) && segPolyDist(t.x1, t.y1, t.x2, t.y2, k.points) < t.width / 2 - 1e-8) out.push({ net: t.net, kind: "track", layer: t.layer });
    }
    if (k.vias !== false) {
      for (const v of result.vias) if (polyDist(v.x, v.y, k.points) < v.size / 2 - 1e-8) out.push({ net: v.net, kind: "via" });
    }
  }
  return out;
}
function routeHard(input, result) {
  return trackShortfalls(input, result.tracks) + (input.keepouts?.length ? keepoutViolations(result, input.keepouts, input.signal).length : 0);
}
function trackShortfalls(input, tracks) {
  const ruledRules = input.netRules ?? {};
  return tracks.filter((t) => {
    const rule = ruledRules[t.net];
    const allowed = input.rules.neck && input.rules.neck > 0 ? Math.min(input.rules.track, input.rules.neck) : input.rules.track;
    const need = Math.max(allowed, input.netWidth?.[t.net] ?? 0, rule?.minWidth ?? 0);
    return t.width < need - 1e-9;
  }).length;
}
var FINE_RETRY_MS = 15e3;
function fineRetryPitch(pitch) {
  return pitch > FINE_PITCH + 1e-9;
}
function adoptFinePitch(input, options, coreOptions, result) {
  if (options.grid != null || options.resume || options.complete === false) return;
  if (result.stats.timedOut || result.stats.yielded || !result.unrouted.length) return;
  const pitch = result.stats.grid.pitch;
  if (!fineRetryPitch(pitch)) return;
  const refs = denseFineRefs(input);
  if (!refs.size || !result.unrouted.some((u) => input.pads.some((p) => p.net === u.net && !!p.ref && refs.has(p.ref)))) return;
  const workerHost = options.workerHost ?? (options.maxExpansions != null && Number.isFinite(options.maxExpansions));
  if (!fineGridFits(input, options.memoryMb, workerHost)) return;
  const remain = Math.min(FINE_RETRY_MS, (options.deadlineMs ?? 6e4) - result.stats.ms.total);
  if (remain < 250) return;
  let trial;
  try {
    trial = withFallbackGrid(() => routeCore(input, {
      ...coreOptions,
      grid: FINE_PITCH,
      deadlineMs: remain,
      resume: void 0,
      onPass: void 0,
      onProgress: void 0,
      debug: void 0
    }));
  } catch (error) {
    if (error instanceof RouterMemoryLimit) return;
    if (error instanceof Error && /grid registration|controller grid|proposal/.test(error.message)) return;
    throw error;
  }
  if (trial.stats.yielded || trial.stats.timedOut || trial.stats.routed <= result.stats.routed) return;
  if (trial.stats.removedByCheck || trackShortfalls(input, trial.tracks)) return;
  if (input.keepouts?.length && keepoutViolations(trial, input.keepouts, input.signal).length) return;
  const gained = trial.stats.routed - result.stats.routed;
  trial.stats.completed = Math.max(trial.stats.completed ?? 0, (result.stats.completed ?? 0) + gained);
  trial.stats.expansions += result.stats.expansions;
  trial.stats.searches += result.stats.searches;
  trial.stats.ms.total += result.stats.ms.total;
  return trial;
}
function route2(input, options = {}) {
  const { mobileParts, commitMobileParts, ...coreOptions } = options;
  let result = routeCore(input, coreOptions);
  if (result.stats.yielded) return result;
  const finer = adoptFinePitch(input, options, coreOptions, result);
  if (finer) result = finer;
  const commitPose = options.allowPartNudge || commitMobileParts;
  if (mobileParts?.length && (options.tryPartNudge || commitPose) && result.unrouted.length) {
    const remain = (options.deadlineMs ?? 8e3) - result.stats.ms.total;
    const budget = Math.min(options.escalateMs ?? 4e3, remain);
    const searched = budget >= 200 ? searchMobileParts(input, result, mobileParts, coreOptions, routeCore, budget, (board) => routeHard(input, board)) : void 0;
    const trial = searched?.nudges[0];
    if (searched?.accepted && commitPose && searched.result && trial) {
      const next = searched.result;
      result.tracks = next.tracks;
      result.vias = next.vias;
      result.unrouted = next.unrouted;
      result.open = next.open;
      result.nudges = searched.nudges;
      result.stats.routed = next.stats.routed;
      result.stats.connections = next.stats.connections;
      result.stats.walledIn = next.stats.walledIn;
      result.stats.thinConnections = next.stats.thinConnections;
      result.stats.timedOut = next.stats.timedOut;
      result.stats.expansions += next.stats.expansions;
      result.stats.searches += next.stats.searches;
      result.stats.failedSearches = next.stats.failedSearches;
      result.stats.failedExpansions += next.stats.failedExpansions;
      result.stats.ms.total += next.stats.ms.total;
      result.stats.ms.escalate = (result.stats.ms.escalate ?? 0) + next.stats.ms.total;
      result.escalation = { ...result.escalation, nudge: { ...trial, applied: true } };
    } else if (searched?.accepted && trial) {
      result.escalation = { ...result.escalation, nudge: { ...trial, applied: false } };
    }
  }
  if (options.tryExtraLayers && options.escalate !== false && options.complete !== false && !Number.isFinite(options.maxExpansions) && !result.stats.timedOut && result.unrouted.length && input.signal.length >= 2 && input.signal.length + 2 <= MAX_COPPER && !input.planeNets?.length) {
    const signal = extraSignalLayers(input.signal, 2);
    const dt = Math.min(options.escalateMs ?? 5e3, (options.deadlineMs ?? 6e4) - result.stats.ms.total);
    if (dt > 0 && signal.length === input.signal.length + 2) {
      const t = performance.now();
      let trial;
      try {
        trial = route2({ ...input, signal }, {
          ...coreOptions,
          deadlineMs: dt,
          resume: void 0,
          onPass: void 0,
          onProgress: void 0,
          debug: void 0,
          tryExtraLayers: false,
          escalate: false,
          tryPartNudge: false,
          allowPartNudge: false
        });
      } catch (error) {
        if (!(error instanceof RouterMemoryLimit)) throw error;
        result.stats.escalationLimited = "memory";
      }
      const ms = performance.now() - t;
      result.stats.ms.escalate = ms;
      result.stats.ms.total += ms;
      if (trial) {
        const { stats, unrouted } = trial;
        result.escalation = { ...result.escalation, extra_layers: {
          added: 2,
          layers: signal,
          routed: stats.routed,
          connections: stats.connections,
          open: unrouted.length,
          ...stackTrial(stats, unrouted.length, result.stats.connections),
          timed_out: stats.timedOut,
          ms,
          method: "full"
        } };
        result.stats.expansions += stats.expansions;
        result.stats.searches += stats.searches;
        result.stats.failedSearches += stats.failedSearches;
      }
    }
  }
  result.stats.ruleShortfalls = trackShortfalls(input, result.tracks);
  if (input.keepApart?.length) {
    const measured = new Set(input.lengthMatch?.flatMap((g) => g.nets));
    if (input.padTrack) {
      const narrowest = /* @__PURE__ */ new Map();
      for (const t of result.tracks)
        narrowest.set(t.net, Math.min(narrowest.get(t.net) ?? Infinity, t.width));
      for (const p of input.pads) {
        const demand = input.padTrack[p.ref + "." + p.num] ?? 0;
        if (demand > input.rules.track && demand > (narrowest.get(p.net) ?? Infinity))
          measured.add(p.net);
      }
    }
    const apart = spreadApart(input, result.tracks, result.vias, input.keepApart, measured);
    if (apart.moved) result.tracks = apart.tracks;
    result.stats.keptApart = {
      moved: apart.moved,
      before: Math.round(apart.before * 10) / 10,
      after: Math.round(apart.after * 10) / 10
    };
  }
  if (input.keepouts?.length) {
    result.stats.keepouts = input.keepouts.filter((k) => k.points.length >= 3).length;
    result.stats.keepoutHits = keepoutViolations(result, input.keepouts, input.signal).length;
  }
  options.debug?.(JSON.stringify({
    event: "returned",
    at: (/* @__PURE__ */ new Date()).toISOString(),
    total: result.stats.connections,
    joins: result.stats.routed,
    open: result.unrouted.length,
    vias: result.vias.length,
    pitchMm: result.stats.grid.pitch,
    checks: routeEvidence(result.stats, result.unrouted.length),
    phasesMs: result.stats.ms
  }));
  return result;
}
export {
  bindWorkerCore,
  controllerBuild,
  route2
};
