/* ============================================================
   ANCHOR · #/verify — 3D Opening Verifier
   Lazy-loaded ES module. index.html calls mountVerify(root, opts)
   when the hash is #/verify[/<job-slug>]; nothing here runs otherwise.

   Data: Anchor loads the job from Supabase (public.verify_jobs, owner-only,
   schema anchor-verify/1) and passes it in as opts.jobData: the simplified
   building model (walls/roofs in plan feet) and the openings, each with its
   ORDER line (vendor sheet) and PLAN callout. Walk / field results go through
   opts.store, which Anchor backs with public.verify_checks.
   Sizes are decimal inches; the rules block mirrors masonryFromRaw().
   ============================================================ */
import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.160.0/+esm";
import { OrbitControls } from "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/controls/OrbitControls.js/+esm";
import { CSS2DRenderer, CSS2DObject } from "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/renderers/CSS2DRenderer.js/+esm";
import { LineSegments2 } from "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/lines/LineSegments2.js/+esm";
import { LineSegmentsGeometry } from "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/lines/LineSegmentsGeometry.js/+esm";
import { LineMaterial } from "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/lines/LineMaterial.js/+esm";

/* ---------------- formatting ---------------- */
export function frac(inches) {
  if (inches == null || isNaN(inches)) return "—";
  let v = Math.round(Math.abs(inches) * 32), w = Math.floor(v / 32), r = v % 32, s = w ? String(w) : "";
  if (r) { let n = r, d = 32; while (n % 2 === 0) { n /= 2; d /= 2; } s += (w ? " " : "") + n + "/" + d; }
  return (inches < 0 ? "-" : "") + (s || "0") + '"';
}
export function ftin(inches) { const v = Math.round(inches * 32) / 32, ft = Math.floor(v / 12); return ft + "'-" + frac(v - ft * 12); }
const pair = (s) => s ? frac(s[0]) + " × " + frac(s[1]) : "—";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function parseIn(s) {
  s = (s || "").trim().replace(/"/g, ""); if (!s) return null; let ft = 0;
  const m = s.match(/^(\d+)'\s*-?\s*(.*)$/); if (m) { ft = +m[1]; s = m[2].trim(); }
  if (!s) return ft * 12;
  const r = s.match(/^(\d+(?:\.\d+)?)?\s*-?\s*(?:(\d+)\/(\d+))?$/); if (!r || (!r[1] && !r[2]) || (r[3] && !+r[3])) return null;
  return ft * 12 + (r[1] ? +r[1] : 0) + (r[2] ? +r[2] / +r[3] : 0);
}
// ✗ reasons the crew taps on the site walk (stored as short codes in verify_checks.tags)
const REASONS = [["not_built", "Not built yet"], ["too_small", "Too small"], ["too_big", "Too big"], ["wrong_height", "Wrong height"], ["wrong_spot", "Wrong location"], ["out_of_square", "Out of square"]];
const REASON_LABEL = Object.fromEntries(REASONS);
export const canBuck = (o, mode) => o.struct === "block" && mode === "mo";
// ✗ reasons; results saved before reasons existed are read from their note ("not built", "not cut yet"…)
const NOTE_REASONS = [["not_built", /\bnot\s+(?:yet\s+)?(?:built|cut|framed|done|poured|there|installed|started)\b|\bno\s+(?:opening|framing)\b/i], ["too_small", /\btoo\s+small\b|\bundersized?\b/i], ["too_big", /\btoo\s+(?:big|large|wide|tall)\b|\boversized?\b/i]];
export const reasonsOf = r => {
  const t = REASONS.map(([key]) => key).filter(key => r?.tags?.includes(key));
  if (t.length || !r || r.status !== "bad" || !r.note) return t;
  return NOTE_REASONS.filter(([, re]) => re.test(r.note)).map(([k]) => k);
};

// Resolve only the reviewed flag. Keep the original flags for the order
// sheet, CSV and reopening. Walk results live in a different store.
export function orderDecisions(reviews) {
  const reviewKey = (id, code) => JSON.stringify([id, code]);
  const decisions = new Set((reviews || []).map(r => reviewKey(r.opening_id, r.code)));
  const confirmed = (o, f) => decisions.has(reviewKey(o.id, f.code));
  const remaining = o => o.flags.filter(f => !confirmed(o, f));
  function updateStatus(o) {
    const open = remaining(o);
    o.flagCount = open.filter(f => f.sev !== "info").length;
    o.status = open.find(f => f.sev !== "info")?.sev || (o.flags.some(f => confirmed(o, f)) ? "confirmed" : open[0]?.sev || "ok");
  }
  function record(o, f, accept) {
    const key = reviewKey(o.id, f.code);
    if (accept) decisions.add(key); else decisions.delete(key);
    updateStatus(o);
  }
  return { confirmed, remaining, updateStatus, record };
}

const BIG_STEPS = [0, .25, .5, .75, 1, 1.25, 1.5];   // "right, but bigger" choices, inches
const TYPE_LABEL = { SH: "single hung", PIC: "picture (fixed)", FRENCH: "French door", DOOR: "swing door", MULTISLIDE: "multi-slide", OHGD: "overhead garage door" };

/* ============================================================
   RULES + PLAN-vs-ORDER ANALYSIS (pure — no Three.js)
   ============================================================ */
export function analyzeJob(job) {
  const R = job.rules;
  for (const o of job.openings) {
    const ord = o.order, plan = o.plan || {};
    o.unit = ord ? ord.unit : plan.size;
    const isMS = o.rule === "multislide", isDoor = o.kind === "door", isOH = o.kind === "ohgd";
    // Expected M.O. by rule (block only)
    let ruleMO = null;
    if (o.struct === "block") {
      if (isOH) ruleMO = [o.unit[0], o.unit[1]];
      else if (isMS) ruleMO = [o.unit[0] + R.multiSlideMO, o.unit[1] + R.multiSlideMO];
      else if (isDoor) ruleMO = [o.unit[0] + R.doorMOWidth, o.unit[1] + R.doorMOHeight];
      else ruleMO = [o.unit[0] + R.windowMO, o.unit[1] + R.windowMO];
    }
    o.ruleMO = ruleMO;
    o.mo = o.struct === "block" ? (ord && ord.mo ? ord.mo : ruleMO) : null;
    o.moSrc = o.struct === "block" ? (ord && ord.mo ? "order" : (isOH ? "plan" : "rule")) : null;
    // R.O.: frame → unit + ½; block → between bucks
    if (ord && ord.ro) { o.ro = ord.ro; o.roSrc = ord.roSrc || "order"; }
    else if (isOH) { o.ro = null; o.roSrc = null; }
    else if (o.struct === "frame") { o.ro = [o.unit[0] + R.roAdd, o.unit[1] + R.roAdd]; o.roSrc = "rule"; }
    else if (isDoor) { o.ro = [o.unit[0] + R.roAdd, o.mo[1] - R.buck]; o.roSrc = "calc"; }
    else { o.ro = [o.unit[0] + R.roAdd, o.unit[1] + R.roAdd]; o.roSrc = "calc"; }

    // Overhead garage doors are by others: kept only as plain holes in the 3D walls,
    // never listed, flagged, walked or put on the order sheet.
    o.byOthers = isOH || (R.byOthersKinds || []).includes(o.kind);
    if (o.byOthers) { o.flags = []; o.status = "ok"; o.flagCount = 0; continue; }

    // ---------- flags ----------
    const F = []; const add = (sev, code, msg) => F.push({ sev, code, msg });
    if (!ord) add("warn", "NOT_ORDERED", job.job?.planOnly ? "Plan only. Confirm sizes, operation and clearances with the supplier before ordering." : "Not on any of these orders. Sizes are from the plan callout.");
    if (ord && plan.type && ord.type && plan.type !== ord.type)
      add("error", "TYPE", `Type mismatch: the plan calls ${TYPE_LABEL[plan.type] || plan.type} (${plan.callout}), but the order is ${TYPE_LABEL[ord.type] || ord.type}.`);
    if (ord && plan.count) {
      const have = ord.type === "FRENCH" ? (ord.panels || ord.units) : ord.units;
      if (have && plan.count !== have) add("error", "COUNT", `Count mismatch: the plan shows ${plan.count}, but the order has ${have} ${ord.type === "FRENCH" ? "panel" : "unit"}${have > 1 ? "s" : ""}.`);
    }
    if (ord && plan.panels && ord.panels && plan.panels !== ord.panels)
      add("error", "PANELS", `Panel count: the plan calls ${plan.panels}-panel, but the order leg is ${ord.panels}-panel.`);
    if (ord && plan.size) {
      const tol = (isDoor || isMS) ? R.doorSizeTolerance : 0.5;
      const dw = ord.unit[0] - plan.size[0], dh = ord.unit[1] - plan.size[1];
      if (Math.abs(dw) > tol || Math.abs(dh) > tol)
        add("error", "SIZE", `Size: the plan calls ${ftin(plan.size[0])} × ${ftin(plan.size[1])}, but the order unit is ${ftin(ord.unit[0])} × ${ftin(ord.unit[1])} (${dw ? (dw > 0 ? "+" : "−") + frac(Math.abs(dw)) + " W" : ""}${dw && dh ? ", " : ""}${dh ? (dh > 0 ? "+" : "−") + frac(Math.abs(dh)) + " H" : ""}).`);
    }
    if (ord && ord.mo && ruleMO) {
      const dw = ord.mo[0] - ruleMO[0], dh = ord.mo[1] - ruleMO[1];
      if (Math.abs(dw) > R.moTolerance || Math.abs(dh) > R.moTolerance)
        add("warn", "MO_RULE", `Order M.O. ${pair(ord.mo)} doesn't match the Anchor rule ${pair(ruleMO)}.`);
    }
    if (o.struct === "block" && o.ro && o.roSrc === "calc" && isMS) add("info", "RO_CALC", "R.O. is calculated. The order only gives the M.O.");
    if (!plan.tagged) add("warn", "UNTAGGED", "Not tagged on the plan, so the location is assumed. Confirm on site.");
    if (plan.assumed) add("info", "ASSUMED", plan.assumed + ". Confirm.");
    if (ord && /bed/i.test(o.room) && o.kind === "window" && ord.egress === false)
      add("warn", "EGRESS", `${o.room} is a sleeping room, but this unit is ordered NOT egress.`);
    if (ord && /non[- ]?impact/i.test(ord.notes || "")) add("info", "IMPACT", "Non-impact unit. It needs an approved shutter or protection system.");
    const rank = { error: 3, warn: 2, info: 1 };
    o.flags = F.sort((a, b) => rank[b.sev] - rank[a.sev]);
    o.status = F.length ? F[0].sev : "ok";
    o.flagCount = F.filter(f => f.sev !== "info").length;
  }
  return job;
}

/* ============================================================
   THEME
   ============================================================ */
const THEMES = {
  dark: {
    skyTop: 0x1d3049, skyMid: 0x486680, skyHorizon: 0x7d919e, glow: 0xffdd9e, glowAmt: .12,
    fog: 0x405466, ground: 0x142332, groundNear: 0x2a4052, gridMinor: 0x526c7c, gridMajor: 0x68899c, gridAlpha: .45,
    hard: 0x323b4b, lawn: 0x14261f, hemiSky: 0xe1efff, hemiGround: 0x8792a1, hemi: 1.35, key: 0xffebca, keyI: 2.65, fill: 0xbad6ff, fillI: .95,
    roof: 0x647589, roofEdge: 0x283846, shadow: .46, exposure: 1.12
  },
  // Sun mode: paper-white, black ink, for reading the numbers in bright sun on site
  paper: {
    skyTop: 0xffffff, skyMid: 0xffffff, skyHorizon: 0xf2f2ee, glow: 0xffffff, glowAmt: 0,
    fog: 0xffffff, ground: 0xffffff, groundNear: 0xffffff, gridMinor: 0xd4d4d4, gridMajor: 0x8c8c8c, gridAlpha: 0.9,
    hard: 0xdddddd, lawn: 0xeeeeee, hemiSky: 0xffffff, hemiGround: 0xc8c8c8, hemi: 1.25, key: 0xffffff, keyI: 1.7, fill: 0xffffff, fillI: 0.35,
    roof: 0x5c6066, roofEdge: 0x000000, shadow: 0.22, stars: false, exposure: 1.0
  },
  light: {
    skyTop: 0x4f8ccc, skyMid: 0x9fc3e6, skyHorizon: 0xece6da, glow: 0xffd9a0, glowAmt: 0.18,
    fog: 0xdfe4e6, ground: 0xc6d2dd, groundNear: 0xe2e9ed, gridMinor: 0xa9b3aa, gridMajor: 0x8296a6, gridAlpha: 0.42,
    hard: 0xd2cfc8, lawn: 0xc9d8be, hemiSky: 0xffffff, hemiGround: 0x9aa7b4, hemi: 1.05, key: 0xfff4e2, keyI: 1.9, fill: 0xbcd4ff, fillI: 0.3,
    roof: 0x53677d, roofEdge: 0x2c3946, shadow: 0.3, stars: false, exposure: 1.0
  }
};

// Only infer a stepped gable when the footprint returns to the wider roof span
// on one side and a full-width triangular end wall matches the roof exactly.
export function fitGable(r, outline, frames, openings) {
  if (r.ends[0] !== "gable" || r.ends[1] !== "hip") return;
  const { x0, x1, y0, y1, pitch, eave } = r, width = y1 - y0;
  const near = (a,b) => Math.abs(a-b) < .01;
  const face = outline.filter(([x,y]) => near(x,x0) && y >= y0-.01 && y <= y1+.01).map(p => p[1]);
  const lo = Math.min(...face), hi = Math.max(...face);
  if (hi <= lo || near(lo,y0) === near(hi,y1)) return;
  const sign = near(hi,y1) ? 1 : -1, base = sign === 1 ? y0 : y1, edge = sign === 1 ? lo : hi;
  const inset = (edge-base)*sign, half = (hi-lo)/2;
  let step;
  for (const dir of [-1,1]) {
    const at = i => outline[(i + outline.length) % outline.length];
    outline.forEach(([x,y],i) => {
      const [j,v] = at(i+dir), [k,w] = at(i+2*dir);
      if (near(x,x0) && near(y,edge) && j>x0 && near(v,edge) && near(j,k) && near(w,base)) step = j;
    });
  }
  if (step == null || x1-step < 2*half) return;
  const wall = frames.find(({a,b,top,bottom}) => near(a[0],x0) && near(b[0],x0)
    && near(Math.min(a[1],b[1]),y0) && near(Math.max(a[1],b[1]),y1)
    && near(bottom,eave) && top.length === 3 && near(top[0][1],eave) && near(top[2][1],eave)
    && near(top[1][0],.5) && near(top[1][1],eave+width*pitch/2));
  if (!wall) return;
  // An inferred wall must never clip or relocate an opening.
  for (const o of openings) {
    const [x,y] = o.at;
    if (o.struct !== "frame" || !near(x,x0) || y < y0 || y > y1) continue;
    const run = Math.min(y-lo,hi-y) - o.ro[0]/24;
    if (run <= 0 || o.sill + o.ro[1]/12 >= eave + run*pitch) return;
  }
  const trim = p => near(p[1],base) ? [x0,edge] : p;
  const frame = { ...wall, a:trim(wall.a), b:trim(wall.b), top:[[0,eave],[.5,eave+half*pitch],[1,eave]] };
  return { wall, frame, step, inset, base, sign, half, width };
}

// Local u runs from the side with the step to the continuous side.
// Equal pitches meet on a diagonal valley from the inside corner.
export function steppedRoof(r, fit, overhang, rake) {
  const { step, inset, base, sign, half, width } = fit;
  const peak = Math.min(width/2, (r.x1-step)/2);
  const p = (x,u,run) => [x, base+sign*u, r.eave+run*r.pitch];
  const front = r.x0-rake, corner = step-overhang, rear = r.x1+overhang;
  const low = -overhang, high = width+overhang;
  const a = p(front,inset+low,low), b = p(front,high,low), ridge = p(front,width-half,half);
  const valley = p(corner,inset+low,low), c = p(corner,low,low), d = p(rear,low,low), e = p(rear,high,low);
  const join = p(step+half,width-half,half), split = p(r.x1-half,width-half,half);
  const left = p(step+peak,peak,peak), right = p(step+peak,width-peak,peak);
  const endL = p(r.x1-peak,peak,peak), endR = p(r.x1-peak,width-peak,peak);
  const tris = [];
  function facet(origin,...points) {
    for (let i=1; i<points.length; i++) {
      const v = points[i-1], w = points[i];
      const area = (v[0]-origin[0])*(w[1]-origin[1]) - (w[0]-origin[0])*(v[1]-origin[1]);
      if (Math.abs(area) > 1e-8) tris.push(origin, area < 0 ? v : w, area < 0 ? w : v);
    }
  }
  facet(a,valley,join,ridge);
  facet(b,e,split,join,ridge);
  facet(join,split,endR,right);
  facet(c,d,endL,left);
  facet(valley,c,left,right,join);
  facet(d,e,split,endR,endL);
  return tris;
}

const EAVE_OVERHANG = 1;
const closeTo = (a,b) => Math.abs(a-b) < .01;

// Extend only a hip that ends partway along its own wall, at a shared
// boundary with a lower roof. Keep the lower plane underneath as a valley.
export function prepareRoofs(model, openings) {
  const { outline, edgeTypes, frameWalls = [], dormers = [] } = model;
  const notes = [], warnings = [], fits = new Map(), ends = new Map();
  const assigned = new Set();
  const roofs = model.roofs.map(source => {
    const r = { ...source }, extended = [];
    for (const side of [0,1]) {
      if (r.ends[side] !== "hip") continue;
      const key = side ? "x1" : "x0", limit = r[key], sign = side ? 1 : -1;
      const targets = new Set();
      outline.forEach(([x,y,type],i) => {
        const [u,v] = outline[(i+1)%outline.length];
        if (!closeTo(y,v) || !(closeTo(y,r.y0) || closeTo(y,r.y1)) ||
            !closeTo(edgeTypes[type].blockTop,r.eave) || (x-limit)*(u-limit) >= 0) return;
        const end = side ? Math.max(x,u) : Math.min(x,u);
        const adjacent = model.roofs.some(other => other.eave < r.eave-.01 &&
          closeTo(side ? other.x0 : other.x1, limit) && closeTo(y,closeTo(y,r.y0) ? other.y0 : other.y1)
          && sign*((side ? other.x1 : other.x0)-end) > 0);
        if (adjacent) targets.add(end);
      });
      if (targets.size === 1) {
        r[key] = [...targets][0];
        extended.push(key);
        notes.push("Extended the higher roof to the end of the block wall.");
      }
    }
    const fit = fitGable(r,outline,frameWalls,openings);
    if (fit) {
      fits.set(r,fit); ends.set(fit.wall,fit.frame);
    }
    // A dormer belongs to the slope it intersects, not simply the nearest peak.
    const hosted = dormers.filter(d => closeTo(d.roofY0,r.y0) && closeTo(d.roofEave,r.eave)
      && d.x0 >= r.x0 && d.x1 <= r.x1 && d.face > r.y0 && d.face < r.y1);
    for (const d of hosted) {
      assigned.add(d);
      const center = (d.x0+d.x1)/2;
      const windows = openings.filter(o => o.struct === "frame" && closeTo(o.at[1],d.face) && o.at[0]>=d.x0 && o.at[0]<=d.x1);
      const label = windows.map(o=>o.id).join(", ") || "Dormer";
      if (windows.length === 1 && !closeTo(windows[0].at[0],center))
        warnings.push(label+" is off center in the dormer. Check the elevation before moving it.");
      const start = fit?.sign === 1 ? fit.step : r.x0;
      if (hosted.length === 1 && (start !== r.x0 || r.ends[0] === "hip") && r.ends[1] === "hip") {
        const extra = 2*center-start-r.x1;
        // Allow a small extra overlap at an inferred join only. Never pull
        // the roof back off a wall or reposition a surveyed opening.
        const joint = extra > 0 ? "x1" : "x0";
        if (extended.includes(joint) && Math.abs(extra) > .01 && Math.abs(extra) <= EAVE_OVERHANG) {
          r[joint] += extra;
          notes.push(`${label} · Centered the hip over the dormer with ${frac(Math.abs(extra)*12)} of extra overlap at the roof joint.`);
        } else if (Math.abs(extra) > .02) {
          warnings.push(`${label} · Dormer is ${frac(Math.abs(extra)*6)} off the hip center. Check the roof plan for an intentional offset.`);
        }
      }
    }
    return r;
  });
  if (fits.size) notes.push(fits.size === 1 ? "Fitted the front gable to the step in the floor plan." :
    `Fitted ${fits.size} front gables to the steps in the floor plan.`);
  for (const d of dormers) if (!assigned.has(d)) warnings.push("Could not match a dormer to its roof slope. Check its eave and position.");
  return { roofs, fits, ends, notes, warnings };
}

// A flat framed return can run slightly past a hip corner. Follow the
// underside of the overhang only on that short, opening-free end.
export function fitReturn(el,roofs) {
  const { a,b,top,bottom,holes,L } = el;
  if (el.mat !== "frame" || el.centered || !closeTo(a[0],b[0]) ||
      top.length !== 2 || top[0][1] !== top[1][1]) return top;
  const h = top[0][1], lo = Math.min(a[1],b[1]), hi = Math.max(a[1],b[1]);
  const matches = roofs.filter(r => closeTo(h,r.eave) && lo < r.y1 && hi > r.y0 &&
    ((closeTo(a[0],r.x0) && r.ends[0] === "hip") || (closeTo(a[0],r.x1) && r.ends[1] === "hip")));
  if (matches.length !== 1) return top;
  const r = matches[0], left = Math.max(0,r.y0-lo), right = Math.max(0,hi-r.y1);
  const [start,end] = a[1]<b[1] ? [left,right] : [right,left];
  if (start+end < .01 || Math.max(start,end)>EAVE_OVERHANG || h-Math.max(start,end)*r.pitch <= bottom+.02 ||
      holes.some(o => (start && o.u0<=start) || (end && o.u1>=L-end))) return top;
  const result = [[0,h-start*r.pitch]];
  if (start) result.push([start/L,h]);
  if (end) result.push([1-end/L,h]);
  result.push([1,h-end*r.pitch]);
  return result;
}

// Clip a wall edge against the plan footprint and height of each roof
// triangle. Merge the covered intervals so even a narrow gap between two
// planes is detected. Three.js coordinates, with Y up. Returns the first
// exposed fraction of the edge, or null for continuous coverage.
export function roofGap(a,b,triangles) {
  const covered = [];
  for (let i=0; i<triangles.length; i+=3) {
    const p = triangles[i], q = triangles[i+1], r = triangles[i+2];
    const cross = (p,q,v) => (q.x-p.x)*(v.z-p.z)-(q.z-p.z)*(v.x-p.x);
    const area = cross(p,q,r);
    if (Math.abs(area)<1e-8) continue;
    const bounds = v => {
      const u = cross(q,r,v)/area, w = cross(r,p,v)/area, t = 1-u-w;
      return [u,w,t,u*p.y+w*q.y+t*r.y-v.y+.001];
    };
    const left = bounds(a), right = bounds(b);
    let lo = 0, hi = 1;
    for (let j=0; j<4; j++) {
      const l = left[j], h = right[j];
      if (l < -1e-8 && h < -1e-8) { hi = -1; break; }
      if (l < -1e-8) lo = Math.max(lo,l/(l-h));
      if (h < -1e-8) hi = Math.min(hi,l/(l-h));
    }
    if (hi>=lo) covered.push([lo,hi]);
  }
  let through = 0;
  for (const [lo,hi] of covered.sort((m,n)=>m[0]-n[0])) {
    if (lo>through+1e-6) break;
    through = Math.max(through,hi);
    if (through>=1-1e-6) return null;
  }
  return through;
}

// Leave a small roof clearance. Limit the drop at each opening's actual span,
// so a high window under the ridge can never lift the eaves.
export function tuckedTop({top, bottom, centered, holes, L}) {
  let drop = centered ? .33 : top.some(([,h]) => Math.abs(h-top[0][1]) > .01) ? .02 : 0;
  if (!drop) return top;
  for (let i=1; i<top.length; i++) {
    const [f,h] = top[i-1], [g,k] = top[i];
    for (const hole of holes) {
      const lo = Math.max(f*L,hole.u0), hi = Math.min(g*L,hole.u1);
      if (lo > hi || g <= f) continue;
      const u = h < k ? lo : hi;
      drop = Math.min(drop, h+(k-h)*(u/L-f)/(g-f) - hole.y1 - .05);
    }
  }
  return drop > 0 ? top.map(([f,h]) => [f, Math.max(bottom,h-drop)]) : top;
}

/* ============================================================
   MOUNT
   ============================================================ */
export async function mountVerify(root, opts = {}) {
  if (!opts.jobData) throw new Error("mountVerify: no job data");
  const job = analyzeJob(JSON.parse(JSON.stringify(opts.jobData)));
  // store: { results: {openingId: {status, mode, note, w, h, ts}}, save(id, rec|null), clearAll(), onStatus(cb) }
  // Anchor's store writes each opening to Supabase (verify_checks); without one, results stay in memory.
  const store = opts.store || { results: {}, save() {}, clearAll() {}, onStatus() {} };
  const R = job.rules, M = job.model;
  const themeName = opts.theme === "paper" ? "paper" : opts.theme === "light" ? "light" : "dark";
  const TH = THEMES[themeName];
  const disposers = [];
  let dirty = true, disposed = false;
  const invalidate = () => { dirty = true; };
  const on = (t, ev, fn, o) => { t.addEventListener(ev, fn, o); disposers.push(() => t.removeEventListener(ev, fn, o)); };

  // Floor plan overlay: on unless this device turned it off.
  const PLAN_KEY = "anchor_verify_plan";
  let planOn = (() => { try { return localStorage.getItem(PLAN_KEY) !== "off"; } catch (_) { return true; } })();
  // Shadows: on by default, off automatically in Top and Inside so the floor plan reads cleanly.
  const SHADOW_KEY = "anchor_verify_shadows";
  let shadowPref = (() => { try { return localStorage.getItem(SHADOW_KEY) !== "off"; } catch (_) { return true; } })();
  let shadowOverride = null;   // a tap on Shadows while in Top/Inside, until you leave that view
  const ELEVS = (M.elevations || []).map(([t, x, y]) => {
    const dx = x - M.center[0], dz = y - M.center[1];
    const n = Math.abs(dx) > Math.abs(dz) ? [Math.sign(dx), 0] : [0, Math.sign(dz)];
    return { t: String(t), n, a: Math.atan2(n[1], n[0]) };
  });
  { // Front, then the right side (seen from the street), rear and left
    const f = ELEVS.findIndex(e => /front/i.test(e.t)), a0 = f >= 0 ? ELEVS[f].a : 0, T = 2 * Math.PI;
    const turn = e => (((a0 - e.a) % T) + T + 1e-9) % T;
    ELEVS.sort((p, q) => turn(p) - turn(q));
  }

  /* ---------------- DOM shell ---------------- */
  const { confirmed, remaining, updateStatus, record } = orderDecisions(opts.reviews);
  job.openings.forEach(updateStatus);
  const icon = d => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
  // one colour per supplier, used for the top edge of each opening's frame and the colour key
  const VENDOR_PAL = [0x3b82f6, 0xc084fc, 0xf472b6, 0x22d3ee, 0xfb923c, 0xe2e8f0];
  const vendors = [...new Set(job.openings.filter(o => !o.byOthers && o.order && o.order.vendor).map(o => o.order.vendor))];
  root.innerHTML = `
  <div class="vf" data-vf-theme="${themeName}">
    <div class="vf-top">
      ${opts.library ? `<button class="vf-btn vf-jobs" data-vf="jobs" aria-label="Save and return to 3D quotes" title="Save and return to 3D quotes">${icon("M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z")}<span>3D quotes</span></button>` : opts.onClose ? `<button class="vf-back" data-vf="close" aria-label="Back to Anchor">‹</button>` : ""}
      <div class="vf-brand"><img src="/brand/anchor-mark.png" alt="" onerror="this.style.display='none'"><div><b>Opening verifier</b><small>${esc(job.job.name)}</small></div></div>
      <div class="vf-tabs" role="tablist">
        <button class="on" data-vf-tab="3d" role="tab" aria-selected="true">3D model</button>
        <button data-vf-tab="order" role="tab" aria-selected="false">${job.job.planOnly ? "Schedule" : "Orders"}<span class="vf-badge" data-orders hidden></span></button>
      </div>
      ${opts.workshop ? `<button class="vf-btn vf-work-btn" data-vf="workshop" title="Open private quote" aria-label="Open Workshop">${icon("M4 4h16v16H4zM8 8h8M8 12h1m3 0h1m3 0h1M8 16h1m3 0h1m3 0h1")}<span>Workshop</span></button>` : ""}
      ${opts.library ? '<button class="vf-btn vf-save-job" data-vf="save-job" title="Save job and Workshop draft">Save job</button>' : ""}
      <div class="vf-sp"></div>
      <span class="vf-sync" data-vf-sync role="status" hidden></span>
      <button class="vf-homebtn" data-vf="gohome" aria-label="Back to overview" title="Back to overview"><svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 9.5 10 3.5l7 6"/><path d="M5 8.5V16.5h10V8.5"/></svg><span>Overview</span></button>
      <div class="vf-tools" data-vf-3dtools>
        ${opts.initialView === "supplier" ? "" : `<button class="vf-btn gold" data-vf="walk">${icon("M5 12l4 4L19 6")} Walk site</button>`}
        <button class="vf-btn${opts.initialView === "supplier" ? " gold" : ""}" data-vf="supplier"><span class="vf-lg">Supplier review</span><span class="vf-sm">Review</span><span class="vf-badge" data-sup-badge hidden></span></button>
        <button class="vf-btn" data-vf="list">${icon("M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5")} Openings</button>
        <button class="vf-btn vf-morebtn" data-vf="more" aria-haspopup="true" aria-expanded="false">More <i>▾</i></button>
        <div class="vf-sec" role="menu">
          <div class="vf-msec"><small>View</small><div>${[["home","House"],["unbox","Unboxed"],["top","Blueprint"],...(M.interior?.doors?.length?[["inside","Inside"]]:[]),...(ELEVS.length?[["elev","Elevations"]]:[])].map(([k,t]) => `<button data-vf="${k}" data-view class="${k === "home" ? "on" : ""}">${t}</button>`).join("")}</div></div>
          <div class="vf-msec"><small>Sizes shown</small><div><button data-l="mo" class="mo"><i></i>Masonry</button><button data-l="ro" class="ro"><i></i>Rough</button><button data-l="unit" class="unit"><i></i>Unit</button></div></div>
          <button class="vf-btn vf-mitem" data-vf="key">Color key</button>
          ${opts.library ? '<button class="vf-btn vf-mitem" data-vf="save-job">Save job</button>' : ""}
          ${opts.share ? `<button class="vf-btn" data-vf="share">Share</button>` : ""}
          <button class="vf-btn on" data-vf="roof">Roof</button>
          <button class="vf-btn${shadowPref ? " on" : ""}" data-vf="shadows" title="Off automatically in Top and Inside views">Shadows</button>
          <button class="vf-btn${planOn ? " on" : ""}" data-vf="plan" title="Floor plan on the floor when the roof is off or in Top view"${M.plan ? "" : " hidden"}>Floor plan</button>
          ${opts.savePlan && opts.loadPdf ? `<button class="vf-btn" data-vf="addplan" title="Line up this job's floor plan PDF with the model">${M.plan ? "Replace floor plan" : "Add floor plan"}</button><input type="file" accept="application/pdf,.pdf" data-plan-file hidden>` : ""}
          <button class="vf-btn on" data-vf="tags">Tags</button>
          <button class="vf-btn" data-vf="roofChecks">Roof checks<span class="vf-badge" data-roof-count hidden></span></button>
          <button class="vf-btn" data-vf="rules">Rules</button>
          ${opts.onSunMode ? `<button class="vf-btn${themeName === "paper" ? " on" : ""}" data-vf="sun" title="High-contrast black-on-white for bright sun">Sun mode</button>` : ""}
        </div>
      </div>
    </div>
    <div class="vf-stage">
      <div class="vf-canvas"></div>
      <div class="vf-labels"></div>
      <div class="vf-views" aria-label="Camera views">
        <button data-vf="home" class="on">${icon("M3 10l9-7 9 7v11H3zM9 21v-8h6v8")}House</button>
        <button data-vf="unbox">${icon("M2 5h20v14H2zM8 5v14M16 5v14")}Unboxed</button>
        <button data-vf="top">${icon("M3 4h18v16H3zM3 10h7v10M10 4v4M14 14h7M14 10v10")}Blueprint</button>
        ${M.interior?.doors?.length?'<button data-vf="inside">Inside</button>':""}
        ${ELEVS.length?`<button data-vf="elev">${icon("M3 21h18M5 21V9l7-5 7 5v12M9 21v-6h6v6")}Elevations</button>`:""}
      </div>
      <div class="vf-inside" hidden></div>
      <div class="vf-inside vf-tour" hidden></div>
      <div class="vf-plan-msg" role="status" hidden></div>
      <div class="vf-zoom" hidden aria-label="Zoom">
        <button data-bp-zoom="1" aria-label="Zoom in">+</button>
        <div class="vf-ztrack" role="slider" aria-label="Zoom" aria-valuemin="0" aria-valuemax="100" tabindex="0"><i></i><b></b></div>
        <button data-bp-zoom="-1" aria-label="Zoom out">−</button>
        <button data-bp="fit" class="fit" title="Fit the whole house" aria-label="Fit the whole house">${icon("M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5")}</button>
        <button data-bp="rot" class="tool" title="Turn the plan 90°" aria-label="Turn the plan a quarter turn">${icon("M4 12a8 8 0 1 0 2.4-5.7M4 4v4.5h4.5")}</button>
        ${M.plan || opts.savePlan ? `<button data-bp="level" class="tool" aria-expanded="false" title="Floor plan strength" aria-label="Floor plan strength"${M.plan ? "" : " hidden"}>${icon("M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18zM12 3v18M12 7.5h4.5M12 12h6M12 16.5h4.5")}</button>
        <div class="vf-bplevel" hidden><span>Plan lines</span><input type="range" min="10" max="100" step="5" aria-label="Floor plan strength"><output></output></div>` : ""}
      </div>
      <div class="vf-bphint" role="status" hidden></div>
      <div class="vf-bpcard" role="dialog" aria-label="Opening details" hidden></div>
      <div class="vf-bpbar" hidden>
        <label class="vf-bpfind" title="Find an opening">${icon("M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM20 20l-4.8-4.8")}<span>Find</span><select data-bp-find aria-label="Find an opening"></select></label>
        <button data-bp="measure" aria-pressed="false" title="Tap two points to measure">${icon("M3 16.5L16.5 3 21 7.5 7.5 21zM7.5 12l2 2M10.5 9l2 2M13.5 6l2 2")}<span>Measure</span></button>
        <button data-bp="fix" aria-pressed="false" title="Show only openings that need fixing">${icon("M5 21V4M5 4h11l-2 4 2 4H5")}<span>To fix <em>0</em></span></button>
        ${M.plan || opts.savePlan ? `<button data-bp="model" aria-pressed="false" title="Hide the house to see only the floor plan"${M.plan ? "" : " hidden"}>${icon("M3 10l9-7 9 7v11H3z")}<span>Hide house</span></button>` : ""}
        <button data-bp="done" class="done">Done</button>
      </div>
      <div class="vf-progress"></div>
      <nav class="vf-jump" aria-label="Openings on this wall" hidden></nav>
      <aside class="vf-list"></aside>
      <section class="vf-panel"></section>
      <div class="vf-layers">
        <button data-l="mo"><i></i>Masonry</button><button data-l="ro"><i></i>Rough</button><button data-l="unit"><i></i>Unit</button>
      </div>
      <div class="vf-legend">
        <button class="vf-keybtn" data-vf="key" aria-expanded="false" aria-label="Color key"><span class="vf-lg">Color key</span><span class="vf-sm">Key</span> <i>▴</i></button>
        <div class="vf-key">
          <div class="vf-keyframe"><svg viewBox="0 0 44 54" width="34" height="42" aria-hidden="true"><path d="M5 5h34" stroke="#3b82f6" stroke-width="4"/><path d="M5 5v44M39 5v44" stroke="#22c55e" stroke-width="4"/><path d="M5 49h34" stroke="#facc15" stroke-width="5"/></svg>
            <div><b>Top</b> supplier · <b>Sides</b> plan vs order · <b>Bottom</b> site walk</div></div>
          <div class="vf-keyrow"><b>Top</b>${vendors.map((v, i) => `<span><i style="background:${"#" + VENDOR_PAL[i % VENDOR_PAL.length].toString(16).padStart(6, "0")}"></i>${esc(v)}</span>`).join("")}</div>
          <div class="vf-keyrow"><b>Sides</b><span><i style="background:#22c55e"></i>Matches plan</span><span><i style="background:#f59e0b"></i>Check</span><span><i style="background:#ef4444"></i>Plan ≠ order</span><span><i style="background:#0891b2"></i>Confirmed difference</span></div>
          <div class="vf-keyrow"><b>Bottom</b><span><i style="background:#22c55e"></i>✓ Right</span><span><i style="background:#facc15"></i>✓ Oversize</span><span><i style="background:#ef4444"></i>✗ Not right</span><span><i class="none"></i>Not checked</span></div>
        </div>
      </div>
      <div class="vf-hint">Drag to rotate · scroll to zoom · select an opening</div>
      <div class="vf-walk" hidden></div>
      <div class="vf-sup" hidden></div>
      <div class="vf-sheet" hidden></div>
      <div class="vf-loading">Building model…</div>
    </div>
    <div class="vf-order" hidden></div>
    ${opts.workshop ? '<section class="vf-workshop" hidden></section>' : ""}
    <div class="vf-modal" hidden><div class="vf-card">
      <div data-roof-report hidden></div>
      <div data-opening-rules>
      <h3>Opening rules</h3>
      <p class="vf-mute">From Anchor's <code>masonryFromRaw()</code> and the M.O. notes on the vendor quotes. A size on the order always wins; the rule fills gaps and checks the order.</p>
      <table>
        <tr><th>Condition</th><th>Masonry (M.O.)</th><th>Rough (R.O.)</th></tr>
        <tr><td>Window in CMU</td><td>unit + ${R.windowMO}" W &amp; H</td><td>unit + ${R.roAdd}" (inside 1½" PT buck, ¼" shim/side)</td></tr>
        <tr><td>Swing / French door in CMU</td><td>W: unit + ${R.doorMOWidth}" · H: unit + ${R.doorMOHeight}"</td><td>head buck only, no sill buck</td></tr>
        <tr><td>Euro-Wall multi-slide</td><td>unit + ${R.multiSlideMO}" W &amp; H</td><td>calc: unit + ½" W · M.O. − 1½" H</td></tr>
        <tr><td>Stick framed (dormer, gables)</td><td>N/A</td><td>unit + ${R.roAdd}" W &amp; H, no buck</td></tr>
      </table>
      <p class="vf-warnbox">⚠ <b>Door height:</b> the Anchor calculator adds 3½" to door height (96 → 99½). The vendors and Anchor's own no-sill buck rule give ~98, so this page uses unit + 2". Window heads are assumed at 8'-2" M.O. to match the doors.</p>
      <p class="vf-mute">Flags: <b class="err">plan ≠ order</b> means type, count, panel or size differ. <b class="warn">check</b> means egress, an untagged location, or an M.O. that doesn't match the rule. Garage doors are by others and aren't verified here. Field check: within ±${frac(R.fieldOk)} = OK, within ±${frac(R.fieldCheck)} = check.</p>
      </div>
      <p style="text-align:right;margin:12px 0 0"><button class="vf-btn" data-vf="closeRules">Close</button></p>
    </div></div>
  </div>`;
  const $ = (s) => root.querySelector(s), $$ = (s) => [...root.querySelectorAll(s)];
  const stage = $(".vf-stage"), canvasWrap = $(".vf-canvas"), labelsEl = $(".vf-labels");
  const panel = $(".vf-panel"), list = $(".vf-list"), orderEl = $(".vf-order");

  /* ---------------- renderer / scene ---------------- */
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = TH.exposure;
  canvasWrap.appendChild(renderer.domElement);
  on(root, "click", invalidate, true);
  const labelR = new CSS2DRenderer({ element: labelsEl });

  const scene = new THREE.Scene();
  const span = Math.max(...M.outline.map(p=>Math.hypot(p[0]-M.center[0],p[1]-M.center[1])));
  scene.fog = new THREE.Fog(TH.fog, Math.max(230,span*5.2), Math.max(560,span*9));
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 2000);
  const controls = new OrbitControls(camera, renderer.domElement);
  on(controls,"change",invalidate);
  controls.enableDamping = true; controls.dampingFactor = 0.09; controls.maxPolarAngle = Math.PI * 0.495;
  controls.minDistance = 3; controls.maxDistance = M.homeDirection ? 850 : 420;

  const [CX, CY] = M.center, UP = new THREE.Vector3(0, 1, 0);
  const HOME_T = new THREE.Vector3(2, 5, 2), HOME_DIR = new THREE.Vector3(...(M.homeDirection || [-96,61,76])).normalize();
  const HOME_PTS = [...M.outline.flatMap(p => [new THREE.Vector3(p[0] - CX, 0, p[1] - CY), new THREE.Vector3(p[0] - CX, 20, p[1] - CY)]),
    ...(M.elevations || []).map(([, x, y]) => new THREE.Vector3(x - CX, 0, y - CY))];
  const W = (x, y, h = 0) => new THREE.Vector3(x - CX, h, y - CY);
  const POLY = M.outline.map(p => [p[0], p[1]]);
  function pip([x, y], poly) { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) c = !c; } return c; }

  /* ---- sky dome (gradient + horizon glow) ---- */
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1400, 48, 24), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false, toneMapped: false,
    uniforms: { top: { value: new THREE.Color(TH.skyTop) }, mid: { value: new THREE.Color(TH.skyMid) }, hor: { value: new THREE.Color(TH.skyHorizon) }, glow: { value: new THREE.Color(TH.glow) }, glowAmt: { value: TH.glowAmt } },
    vertexShader: `varying vec3 vP; void main(){ vP=normalize(position); gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: `uniform vec3 top,mid,hor,glow; uniform float glowAmt; varying vec3 vP;
      void main(){ float h=vP.y; vec3 c = h>0.18 ? mix(mid,top,smoothstep(.18,.85,h)) : mix(hor,mid,smoothstep(-.02,.18,h));
        float g = exp(-abs(h-.02)*16.)*glowAmt*(0.6+0.4*max(0.,-vP.x)); c += glow*g; gl_FragColor=vec4(c,1.);
        #include <colorspace_fragment>
      }`
  }));
  scene.add(sky);

  /* ---- ground: radial vignette + blueprint grid ---- */
  const groundMat = new THREE.ShaderMaterial({
    transparent: false, fog: false, toneMapped: false,
    uniforms: { cFar: { value: new THREE.Color(TH.ground) }, cNear: { value: new THREE.Color(TH.groundNear) }, gMinor: { value: new THREE.Color(TH.gridMinor) }, gMajor: { value: new THREE.Color(TH.gridMajor) }, gA: { value: TH.gridAlpha }, fogC: { value: new THREE.Color(TH.fog) } },
    vertexShader: `varying vec2 vW; void main(){ vec4 w=modelMatrix*vec4(position,1.); vW=w.xz; gl_Position=projectionMatrix*viewMatrix*w; }`,
    fragmentShader: `uniform vec3 cFar,cNear,gMinor,gMajor,fogC; uniform float gA; varying vec2 vW;
      float line(vec2 p,float s){ vec2 g=abs(fract(p/s-.5)-.5)/fwidth(p/s); return 1.-min(min(g.x,g.y),1.); }
      void main(){ float d=length(vW); vec3 c=mix(cNear,cFar,smoothstep(20.,170.,d));
        float fade=1.-smoothstep(60.,210.,d);
        c=mix(c,gMinor,line(vW,4.)*.35*gA*fade); c=mix(c,gMajor,line(vW,20.)*.55*gA*fade);
        c=mix(c,fogC,smoothstep(190.,520.,d)); gl_FragColor=vec4(c,1.);
        #include <colorspace_fragment>
      }`
  });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(3500, 3500), groundMat);
  ground.rotation.x = -Math.PI / 2; ground.position.y = -0.47; scene.add(ground);
  // depth nudge: the shadow layer sits only 0.03 ft above the ground, so without it phones
  // can't tell which is on top and the shadows flicker as the view moves
  const shadowCatcher = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), new THREE.ShadowMaterial({ opacity: TH.shadow, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
  shadowCatcher.rotation.x = -Math.PI / 2; shadowCatcher.position.y = -0.44; shadowCatcher.receiveShadow = true; scene.add(shadowCatcher);
  const shapeFrom = (poly) => new THREE.Shape(poly.map(p => new THREE.Vector2(p[0] - CX, -(p[1] - CY))));
  const flat = (poly, color, y, depth = 0.05) => { const m = new THREE.Mesh(new THREE.ExtrudeGeometry(shapeFrom(poly), { depth, bevelEnabled: false }), new THREE.MeshStandardMaterial({ color, roughness: 1 })); m.rotation.x = -Math.PI / 2; m.position.y = y; m.receiveShadow = true; scene.add(m); return m; };
  // Driveway / walkway slabs (M.hardscape) are intentionally not drawn: they flickered
  // through the ground and add nothing to verifying openings.
  const slab = flat(POLY, 0xd9d6cf, -0.44, 0.4);

  /* ---- lights ---- */
  scene.add(new THREE.HemisphereLight(TH.hemiSky, TH.hemiGround, TH.hemi));
  const sun = new THREE.DirectionalLight(TH.key, TH.keyI);
  sun.position.set(-70, 105, 55); sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048); sun.shadow.bias = -0.0004;
  Object.assign(sun.shadow.camera, { left: -95, right: 95, top: 95, bottom: -95, near: 10, far: 320 }); scene.add(sun);
  const fill = new THREE.DirectionalLight(TH.fill, TH.fillI); fill.position.set(80, 40, -60); scene.add(fill);

  /* ---- textures & materials ---- */
  function canvasTex(w, h, draw, rx, ry) { const c = document.createElement("canvas"); c.width = w; c.height = h; draw(c.getContext("2d"), w, h); const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(rx, ry); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t; }
  const blockTex = canvasTex(256, 128, (g, w, h) => {
    g.fillStyle = "#c4c3bd"; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 1200; i++) { const v = Math.random() < .5 ? 0 : 255; g.fillStyle = `rgba(${v},${v},${v},.04)`; g.fillRect(Math.random() * w, Math.random() * h, 2, 2); }
    g.fillStyle = "#94938d"; g.fillRect(0, 0, w, 3); g.fillRect(0, h / 2 - 1, w, 3); g.fillRect(0, 0, 3, h / 2); g.fillRect(w / 2, 0, 3, h / 2); g.fillRect(w / 4, h / 2, 3, h / 2); g.fillRect(3 * w / 4, h / 2, 3, h / 2);
  }, 1 / (32 / 12), 1 / (16 / 12));
  const woodTex = canvasTex(128, 128, (g, w, h) => {
    g.fillStyle = "#d9b57b"; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 60; i++) { g.strokeStyle = `rgba(120,80,30,${Math.random() * .15})`; g.beginPath(); const y = Math.random() * h; g.moveTo(0, y); g.bezierCurveTo(w / 3, y + 4, 2 * w / 3, y - 4, w, y + 2); g.stroke(); }
    g.fillStyle = "rgba(120,78,30,.45)"; g.fillRect(0, 0, 4, h);
  }, 1 / (16 / 12), 1 / (16 / 12));
  // Roof courses follow the slope, with a separate projection for each hip.
  const shingles = canvasTex(512, 256, g => {
    for (let row = 0; row < 12; row++) {
      const y = row * 256 / 12;
      for (let col = -1; col < 8; col++) {
        const x = col * 64 + (row % 2) * 32, c = 224 + ((row * 17 + col * 7) % 24);
        g.fillStyle = `rgb(${c},${c},${c})`; g.fillRect(x,y,65,23);
        g.fillStyle = "#0002"; g.fillRect(x,y,1.7,22);
      }
      g.fillStyle = "#0003"; g.fillRect(0,y,512,2);
      g.fillStyle = "#fff6"; g.fillRect(0,y+2,512,1);
    }
  }, 1/12, 1/6);
  const skyGlass = canvasTex(128,256,g => {
    const grad = g.createLinearGradient(0,0,0,256);
    grad.addColorStop(0,"#395777"); grad.addColorStop(.56,"#9ec9df"); grad.addColorStop(.57,"#668493"); grad.addColorStop(1,"#203b52");
    g.fillStyle = grad; g.fillRect(0,0,128,256);
    g.fillStyle = "#ffffff22"; g.transform(1,0,-.44,1,95,0); g.fillRect(0,0,37,256); g.fillRect(43,0,8,256);
  },1,1);
  const MAT = {
    block: new THREE.MeshStandardMaterial({ map: blockTex, roughness: .95 }),
    frame: new THREE.MeshStandardMaterial({ map: woodTex, roughness: .85 }),
    roof: new THREE.MeshStandardMaterial({ map: shingles, color: TH.roof, roughness: .85, side: THREE.DoubleSide }),
    porch: new THREE.MeshStandardMaterial({ color: TH.roof, roughness: .8 }),
    cmu: new THREE.MeshStandardMaterial({ color: 0xcfccc5, roughness: .95 }),
    timber: new THREE.MeshStandardMaterial({ color: 0xa8784a, roughness: .8 }),
    buck: new THREE.MeshStandardMaterial({ color: 0x9fae6e, roughness: .8 }),
    stud: new THREE.MeshStandardMaterial({ color: 0xe0b874, roughness: .8 }),
    ufr: new THREE.MeshStandardMaterial({ color: 0x1f2226, roughness: .45, metalness: .25 }),
    glass: new THREE.MeshStandardMaterial({ map: skyGlass, roughness: .15, metalness: .05, transparent: true, opacity: .85, depthWrite: false, side: THREE.DoubleSide }),
    etch: new THREE.MeshStandardMaterial({ color: 0xe9eef2, roughness: .6, transparent: true, opacity: .88, side: THREE.DoubleSide }),
    ohgd: new THREE.MeshStandardMaterial({ color: 0xeef0f2, roughness: .6 }),
    ohgdLine: new THREE.MeshStandardMaterial({ color: 0xb7bec6, roughness: .6 }),
    ohgdGlass: new THREE.MeshStandardMaterial({ color: 0x33414f, roughness: .1 }),
    hw: new THREE.MeshStandardMaterial({ color: 0xb8bcc0, metalness: .8, roughness: .3 }),
    hit: new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }),
  };
  if (M.facets?.length) {
    const finish = (color,map=null)=>new THREE.MeshStandardMaterial({color,map,roughness:.8,side:THREE.DoubleSide});
    const seam = (base,dark,light)=>canvasTex(128,128,(g,w,h)=>{
      g.fillStyle=base; g.fillRect(0,0,w,h);
      g.fillStyle=dark; g.fillRect(0,0,4,h);
      g.fillStyle=light; g.fillRect(4,0,5,h);
    },.75,.75);
    Object.assign(MAT,{metal:finish(0x909da8,seam("#768898","#445565","#aabbc4")),
      siding:finish(0xffffff,seam("#ede9dc","#b7afa1","#fffdf4")),trim:finish(0xe0dacb),
      brick:finish(0xcbaf9e,blockTex),fascia:finish(0x334252),concrete:finish(0xc8c3ba)});
  }
  const lineMats = [];
  const lmat = (color, width) => { const m = new LineMaterial({ color, linewidth: width, depthTest: false, transparent: true }); lineMats.push(m); return m; };
  const segs = (arr, mat) => { const g = new LineSegmentsGeometry(); g.setPositions(arr); const l = new LineSegments2(g, mat); l.renderOrder = 20; return l; };

  /* ---------------- walls ---------------- */
  const T_BLOCK = 8 / 12, T_FRAME = 6 / 12;
  const frames = M.frameWalls || [];
  const { roofs: roofPlanes, fits: fitted, ends, notes: roofNotes, warnings: roofWarnings } = prepareRoofs(M,job.openings);
  // Height of the pitched roof over a plan point (0 outside).
  const roofH = (x, y) => {
    let h = 0;
    for (const r of roofPlanes) {
      if (x <= r.x0 || x >= r.x1 || y <= r.y0 || y >= r.y1) continue;
      let d = Math.min(y-r.y0, r.y1-y);
      const fit = fitted.get(r);
      if (fit) {
        const u = (y-fit.base)*fit.sign;
        d = Math.min(d, Math.max(u-fit.inset, x-fit.step));
        if (d < 0) continue;
      }
      if (r.ends[0] === "hip") d = Math.min(d, x-r.x0);
      if (r.ends[1] === "hip") d = Math.min(d, r.x1-x);
      h = Math.max(h, r.eave + d*r.pitch);
    }
    return h;
  };
  const elements = [];
  M.outline.forEach((p, i) => {
    const q = M.outline[(i + 1) % M.outline.length], et = M.edgeTypes[p[2]];
    const a = [p[0], p[1]], b = [q[0], q[1]];
    elements.push({ a, b, mat: "block", finish: et.finish, t: T_BLOCK, bottom: et.bottom, top: [[0, et.blockTop], [1, et.blockTop]] });
    if (et.frameTop) elements.push({ a, b, mat: "frame", t: T_FRAME, bottom: et.blockTop, top: et.frameTop });
  });
  for (const fw of frames) elements.push({ ...(ends.get(fw) || fw), mat: "frame", t: T_FRAME });
  for (const el of elements) {
    const dx = el.b[0] - el.a[0], dy = el.b[1] - el.a[1]; el.L = Math.hypot(dx, dy);
    el.dir = new THREE.Vector3(dx / el.L, 0, dy / el.L);
    const n = new THREE.Vector3(-el.dir.z, 0, el.dir.x), at = f => [el.a[0] + dx * f, el.a[1] + dy * f];
    // Which side is outside? Upper and interior walls (gables, dormer, clerestory): the side with
    // the lower roof. A single footprint test got the garage gable backwards (the bump-out sits
    // right under it) and walk-mode then looked at W19 from inside the house.
    let vote = 0;
    if (el.bottom > 1 || el.centered) for (const f of [.25, .5, .75]) { const [px, py] = at(f); vote += Math.sign(roofH(px + n.x * 1.5, py + n.z * 1.5) - roofH(px - n.x * 1.5, py - n.z * 1.5)); }
    if (!vote) for (const f of [.2, .5, .8]) { const [px, py] = at(f); vote += (pip([px + n.x * .6, py + n.z * .6], POLY) ? 1 : 0) - (pip([px - n.x * .6, py - n.z * .6], POLY) ? 1 : 0); }
    el.inward = vote >= 0 ? n : n.clone().negate();
    el.outward = el.inward.clone().negate();
    el.maxTop = Math.max(...el.top.map(t => t[1])); el.holes = [];
  }
  for (const o of job.openings) {
    o.hole = o.struct === "block" ? o.mo : o.ro;
    const hw = o.hole[0] / 12, hh = o.hole[1] / 12, base = o.base ?? 0;
    o.s = o.struct === "frame" ? o.sill : (o.kind === "window" ? base + ((o.headInches ?? R.windowHeadMO) - o.mo[1]) / 12 : base);
    let best = null, bd = .3;
    for (const el of elements) {
      if (el.mat !== o.struct) continue;
      const vx = o.at[0] - el.a[0], vy = o.at[1] - el.a[1];
      const u = vx * el.dir.x + vy * el.dir.z, d = Math.abs(-vx * el.dir.z + vy * el.dir.x);
      if (u < -.05 || u > el.L + .05 || d >= bd) continue;
      if (o.s < el.bottom - .02 || o.s + hh > el.maxTop + .02) continue;
      best = el; bd = d; o.u = u;
    }
    if (!best) { console.warn("[verify] no wall for", o.id); continue; }
    o.el = best; best.holes.push({ u0: o.u - hw / 2, u1: o.u + hw / 2, y0: o.s, y1: o.s + hh });
  }
  for (const el of elements) {
    const profile = fitReturn(el,roofPlanes);
    if (profile !== el.top) {
      roofNotes.push("Fitted the framed wall corner under the hip overhang.");
      el.top = profile;
    }
    el.top = tuckedTop(el);
  }
  const wallGroup = new THREE.Group(); scene.add(wallGroup);
  for (const el of elements) {
    const L = el.L, b = el.bottom, eps = .03;
    const notch = el.holes.filter(h => h.y0 <= b + eps).sort((p, q) => p.u0 - q.u0), holes = el.holes.filter(h => h.y0 > b + eps);
    const pts = [];
    if (!(notch.length && notch[0].u0 <= eps)) pts.push([0, b]);
    for (const h of notch) { const u0 = Math.max(0, h.u0), u1 = Math.min(L, h.u1); if (u0 > eps) pts.push([u0, b]); pts.push([u0, h.y1], [u1, h.y1]); if (u1 < L - eps) pts.push([u1, b]); }
    if (!(notch.length && notch[notch.length - 1].u1 >= L - eps)) pts.push([L, b]);
    [...el.top].reverse().forEach(([f, h]) => pts.push([f * L, h]));
    const clean = pts.filter((p, i) => { const q = pts[(i + pts.length - 1) % pts.length]; return Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-4; });
    const shape = new THREE.Shape(clean.map(p => new THREE.Vector2(p[0], p[1])));
    for (const h of holes) { const ph = new THREE.Path(); ph.moveTo(h.u0, h.y0); ph.lineTo(h.u1, h.y0); ph.lineTo(h.u1, h.y1); ph.lineTo(h.u0, h.y1); ph.closePath(); shape.holes.push(ph); }
    const geo = new THREE.ExtrudeGeometry(shape, { depth: el.t, bevelEnabled: false });
    const Z = new THREE.Vector3().crossVectors(el.dir, UP);
    if (el.centered) geo.translate(0, 0, -el.t / 2); else if (Z.dot(el.inward) < 0) geo.translate(0, 0, -el.t);
    const m4 = new THREE.Matrix4().makeBasis(el.dir, UP, Z); m4.setPosition(el.a[0] - CX, 0, el.a[1] - CY); geo.applyMatrix4(m4);
    const mesh = new THREE.Mesh(geo, MAT[el.finish] || MAT[el.mat]); mesh.castShadow = mesh.receiveShadow = true;
    // each wall hangs off a pivot on its outside ground line so Unboxed can lay it flat
    el.P = new THREE.Vector3(el.a[0] - CX, 0, el.a[1] - CY); const pv = new THREE.Group(); pv.position.copy(el.P); mesh.position.copy(el.P).negate(); pv.add(mesh); wallGroup.add(pv); el.wallPivot = pv;
  }
  // porch columns / flat porch roofs fade out when an opening is in focus so they never block the view
  const ghostMat = (m) => { const g = m.clone(); g.transparent = true; g.opacity = .14; g.depthWrite = false; return g; };
  const ghostables = [];
  for (const c of (M.columns || [])) { const m = new THREE.Mesh(new THREE.BoxGeometry(c.size, c.h, c.size), MAT[c.mat] || MAT.cmu); m.position.copy(W(c.at[0], c.at[1], c.h / 2)); m.castShadow = true; m.userData.solid = m.material; m.userData.ghost = ghostMat(m.material); scene.add(m); ghostables.push(m); }

  /* ---------------- roofs ---------------- */
  const roofGroup = new THREE.Group(); scene.add(roofGroup);
  const surfaces = [];
  function addTris(tris, mat) {
    if (mat===MAT.roof || mat===MAT.metal) surfaces.push(...tris);
    const g = new THREE.BufferGeometry().setFromPoints(tris); g.computeVertexNormals();
    const uv = [];
    for (let i=0; i<tris.length; i+=3) {
      const [a,b,c] = tris.slice(i,i+3);
      const n = new THREE.Triangle(a,b,c).getNormal(new THREE.Vector3());
      const axis = Math.abs(n.z) >= Math.abs(n.x) ? "x" : "z";
      for (const p of [a,b,c]) {
        if (Math.abs(n.y)>.999) uv.push(p.x,p.z);
        else uv.push(p[axis],p.y/Math.max(.1,Math.hypot(n.x,n.z)));
      }
    }
    g.setAttribute("uv", new THREE.Float32BufferAttribute(uv,2));
    const m = new THREE.Mesh(g, mat); m.castShadow = m.receiveShadow = true; roofGroup.add(m);
    roofGroup.add(new THREE.LineSegments(new THREE.EdgesGeometry(g, 20), new THREE.LineBasicMaterial({ color: TH.roofEdge })));
  }
  // Explicit plan faces allow intersecting ridges and different pitches.
  for (const {points,finish} of M.facets || []) {
    const vertices=points.map(p=>W(...p)), tris=[];
    for(let i=2;i<vertices.length;i++) tris.push(vertices[0],vertices[i-1],vertices[i]);
    addTris(tris,MAT[finish] || MAT.roof);
  }
  for (const d of M.details || []) {
    const [length,width,height]=d.size;
    const m=new THREE.Mesh(new THREE.BoxGeometry(length,height,width),MAT[d.mat]||MAT.cmu);
    m.position.copy(W(...d.at)); m.castShadow=m.receiveShadow=true; roofGroup.add(m);
  }
  for (const r of roofPlanes) {
    const o = EAVE_OVERHANG, og = .6, hipW = r.ends[0] === "hip", hipE = r.ends[1] === "hip";
    if (fitted.has(r)) {
      addTris(steppedRoof(r, fitted.get(r), o, og).map(p => W(...p)), MAT.roof);
      continue;
    }
    const X0 = r.x0 - (hipW ? o : og), X1 = r.x1 + (hipE ? o : og), Y0 = r.y0 - o, Y1 = r.y1 + o;
    const s = (Y1 - Y0) / 2, ym = (Y0 + Y1) / 2, eH = r.eave - o * r.pitch, rH = eH + s * r.pitch;
    let xa = hipW ? X0 + s : X0, xb = hipE ? X1 - s : X1; if (xa > xb) xa = xb = (xa + xb) / 2;
    const t = [], q = (a, b, c, d) => t.push(a, b, c, a, c, d);
    q(W(X0, Y0, eH), W(X1, Y0, eH), W(xb, ym, rH), W(xa, ym, rH));
    q(W(X1, Y1, eH), W(X0, Y1, eH), W(xa, ym, rH), W(xb, ym, rH));
    if (hipW) t.push(W(X0, Y1, eH), W(X0, Y0, eH), W(xa, ym, rH));
    if (hipE) t.push(W(X1, Y0, eH), W(X1, Y1, eH), W(xb, ym, rH));
    addTris(t, MAT.roof);
  }
  // Check valleys against the parent planes before adding the dormer's own roof.
  const parentSurfaces = surfaces.slice();
  for (const d of (M.dormers || [])) {
    const base = d.roofEave + (d.face - d.roofY0) * d.pitch, xm = (d.x0 + d.x1) / 2, ov = .3;
    const yAt = (h) => d.roofY0 + (h - d.roofEave) / d.pitch;
    const ridgeEnd = W(xm,yAt(d.ridge),d.ridge);
    if ([d.x0,d.x1].some(x => roofGap(W(x,yAt(d.wallTop),d.wallTop),ridgeEnd,parentSurfaces) !== null))
      roofWarnings.push("A dormer valley misses the main roof. Check its location, pitch and ridge height.");
    const eaveH = d.wallTop - ov * (d.ridge - d.wallTop) / ((d.x1 - d.x0) / 2);
    const t = [], q = (a, b, c, e) => t.push(a, b, c, a, c, e);
    q(W(d.x0 - ov, d.face - .5, eaveH), W(d.x0 - ov, yAt(eaveH), eaveH), W(xm, yAt(d.ridge), d.ridge), W(xm, d.face - .5, d.ridge));
    q(W(d.x1 + ov, yAt(eaveH), eaveH), W(d.x1 + ov, d.face - .5, eaveH), W(xm, d.face - .5, d.ridge), W(xm, yAt(d.ridge), d.ridge));
    addTris(t, MAT.roof);
    for (const x of [d.x0, d.x1]) { // cheek walls
      const s = new THREE.Shape([new THREE.Vector2(d.face, base), new THREE.Vector2(d.face, d.wallTop), new THREE.Vector2(yAt(d.wallTop), d.wallTop)]);
      const m = new THREE.Mesh(new THREE.ExtrudeGeometry(s, { depth: .4, bevelEnabled: false }), MAT.frame);
      m.rotation.y = -Math.PI / 2; m.position.set(x - CX + (x === d.x0 ? .4 : 0), 0, -CY); m.castShadow = true; m.userData.cheek = true; wallGroup.add(m);
    }
  }
  for (const f of (M.flatRoofs || [])) { const m = new THREE.Mesh(new THREE.BoxGeometry(f.x1 - f.x0, .5, f.y1 - f.y0), MAT.porch); m.position.copy(W((f.x0 + f.x1) / 2, (f.y0 + f.y1) / 2, f.h + .25)); m.castShadow = m.receiveShadow = true; m.userData.solid = m.material; m.userData.ghost = ghostMat(m.material); roofGroup.add(m); ghostables.push(m); }
  for (const f of M.flatRoofs || []) {
    const a = W(f.x0,f.y0,f.h+.5), b = W(f.x1,f.y0,f.h+.5), c = W(f.x1,f.y1,f.h+.5), d = W(f.x0,f.y1,f.h+.5);
    surfaces.push(a,b,c,a,c,d);
  }
  const elevLabels = [];
  // FRONT / REAR / LEFT SIDE / RIGHT SIDE painted flat on the ground outside each side, each one
  // reading the right way up for someone standing on that side looking at the house.
  {
    const ink = themeName === "paper" ? "#000000" : themeName === "light" ? "#8a6a2e" : "#c9a558";
    const paint = (t) => {
      const fs = 120, cv = document.createElement("canvas"), cx = cv.getContext("2d"), font = `400 ${fs}px Anton, Impact, "Arial Narrow", sans-serif`;
      cx.font = font; const sp = fs * 0.16, tw = [...t].reduce((a, ch) => a + cx.measureText(ch).width + sp, -sp);
      cv.width = Math.ceil(tw + fs * 0.4); cv.height = Math.ceil(fs * 1.3);
      cx.font = font; cx.fillStyle = ink; cx.textBaseline = "middle"; let x = fs * 0.2;
      for (const ch of t) { cx.fillText(ch, x, cv.height / 2); x += cx.measureText(ch).width + sp; }
      return cv;
    };
    const SIZE = 5;   // letter height on the ground, feet
    for (const [t, x, y] of (M.elevations || [])) {
      // outward direction = from the house centre toward the label, snapped to the nearest axis
      const dx = x - CX, dz = y - CY, n = Math.abs(dx) > Math.abs(dz) ? new THREE.Vector3(Math.sign(dx), 0, 0) : new THREE.Vector3(0, 0, Math.sign(dz));
      const cv = paint(t), tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(SIZE * cv.width / cv.height, SIZE),
        new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.85, depthWrite: false, toneMapped: false, fog: true, polygonOffset: true, polygonOffsetFactor: -4 }));
      const up = n.clone().negate(), right = new THREE.Vector3().crossVectors(up.clone().negate(), new THREE.Vector3(0, 1, 0)).negate();
      // basis: plane X → reading direction, plane Y → toward the house, plane normal → sky
      mesh.matrixAutoUpdate = false;
      const pos = W(x, y, -0.4).add(n.clone().multiplyScalar(4));
      mesh.matrix.makeBasis(right, up, new THREE.Vector3(0, 1, 0)).setPosition(pos);
      mesh.renderOrder = 2; scene.add(mesh); elevLabels.push(mesh); mesh.userData.p0 = pos.clone(); mesh.userData.n = n;
      // Anton may still be loading: repaint once it's ready
      if (document.fonts && document.fonts.load) document.fonts.load("400 120px Anton").then(() => { if (disposed) return; invalidate(); const c2 = paint(t); tex.image = c2; tex.needsUpdate = true; mesh.geometry.dispose(); mesh.geometry = new THREE.PlaneGeometry(SIZE * c2.width / c2.height, SIZE); }).catch(() => {});
    }
  }

  /* ---------------- opening objects ---------------- */
  const bx = (w, h, d, x, y, z, mat) => { const m = new THREE.Mesh(new THREE.BoxGeometry(Math.max(w, .01), Math.max(h, .01), d), mat); m.position.set(x, y, z); m.castShadow = true; return m; };
  const ring = (g, w, h, cx, cy, z, d, bs, bt, bb, mat = MAT.ufr) => { g.add(bx(bs, h, d, cx - w / 2 + bs / 2, cy, z, mat), bx(bs, h, d, cx + w / 2 - bs / 2, cy, z, mat), bx(w - 2 * bs, bt, d, cx, cy + h / 2 - bt / 2, z, mat), bx(w - 2 * bs, bb, d, cx, cy - h / 2 + bb / 2, z, mat)); };
  const pane = (g, w, h, cx, cy, z, mat = MAT.glass) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat); m.position.set(cx, cy, z); g.add(m); };
  const grid = (g, w, h, cx, cy, z, gv = 0, gh = 0) => { for (let i = 1; i <= gv; i++) g.add(bx(.05, h, .05, cx - w / 2 + i * w / (gv + 1), cy, z, MAT.ufr)); for (let i = 1; i <= gh; i++) g.add(bx(w, .05, .05, cx, cy - h / 2 + i * h / (gh + 1), z, MAT.ufr)); };
  function lite(g, type, w, h, cx, cy, st) {
    const F = .15, d = .3, z = -.2; ring(g, w, h, cx, cy, z, d, F, F, F); const iw = w - 2 * F, ih = h - 2 * F;
    if (type === "sh") { g.add(bx(iw, .12, d * .7, cx, cy, z + .04, MAT.ufr)); pane(g, iw, ih, cx, cy, z); const sh = (ih - .12) / 2; grid(g, iw, sh, cx, cy + .06 + sh / 2, z + .06, st.gv || 0, 0); grid(g, iw, sh, cx, cy - .06 - sh / 2, z + .06, st.gv || 0, 0); }
    else { pane(g, iw, ih, cx, cy, z); grid(g, iw, ih, cx, cy, z + .06, st.gv || 0, st.gh || 0); }
  }
  function makeUnit(o) {
    const g = new THREE.Group(), st = o.style;
    const [left,right] = (st.sides || [0,0]).map(v=>v/12);
    const transom=(st.transom||0)/12, full=o.unit[0]/12, uw=full-left-right, uh=o.unit[1]/12-transom, cy=uh/2;
    const outer = new THREE.Group(); outer.add(g); g.position.x=(left-right)/2;
    if (left) lite(outer,"pic",left,uh,(left-full)/2,cy,{gh:4});
    if (right) lite(outer,"pic",right,uh,(full-right)/2,cy,{gh:4});
    if (transom) {
      const widths=st.t==="mull" ? Array(st.n).fill(full/st.n) : [left,uw/2,uw/2,right].filter(Boolean);
      let x=-full/2;
      for(const width of widths) { lite(outer,"pic",width,transom,x+width/2,uh+transom/2,{}); x+=width; }
    }
    if (st.t === "sh" || st.t === "pic") lite(g, st.t, uw, uh, 0, cy, st);
    else if (st.t === "mull") { const n = st.n, m = .06, w = (uw - (n - 1) * m) / n; for (let i = 0; i < n; i++) lite(g, st.u, w, uh, -uw / 2 + w / 2 + i * (w + m), cy, st); }
    else if (st.t === "french2" || st.t === "door1") {
      const J = .11, d = .38, z = -.22; ring(g, uw, uh, 0, cy, z, d, J, J, .06);
      const n = st.t === "french2" ? 2 : 1, lw = (uw - 2 * J) / n, lh = uh - J - .06;
      for (let i = 0; i < n; i++) {
        const cx = -uw / 2 + J + lw / 2 + i * lw, ly = .06 + lh / 2; ring(g, lw, lh, cx, ly, z + .02, .16, .36, .42, .62);
        const gw = lw - .72, gh = lh - 1.04, gy = .06 + .62 + gh / 2; pane(g, gw, gh, cx, gy, z + .02, st.etch ? MAT.etch : MAT.glass); grid(g, gw, gh, cx, gy, z + .1, st.gv || 0, st.gh || 0);
        g.add(bx(.06, .5, .08, cx + (n === 2 ? (i === 0 ? lw / 2 - .25 : -lw / 2 + .25) : lw / 2 - .3), ly, z + .14, MAT.hw));
      }
    } else if (st.t === "slider") {
      const n = st.n, F = .17, z = -.22; ring(g, uw, uh, 0, cy, z, .42, .12, .14, .06);
      const pw = (uw - .24) / n; for (let i = 0; i < n; i++) { const cx = -uw / 2 + .12 + pw / 2 + i * pw, zz = z + (i % 2 ? .08 : -.04); ring(g, pw, uh - .2, cx, .06 + (uh - .2) / 2, zz, .12, F, F, .3); pane(g, pw - 2 * F, uh - .2 - F - .3, cx, .3 + (uh - .2 - F - .3) / 2 + .06, zz); }
    } else if (st.t === "ohgd") {
      const z = -.25, sec = 4, sh = uh / sec; g.add(bx(uw, uh, .15, 0, uh / 2, z, MAT.ohgd));
      for (let i = 1; i < sec; i++) g.add(bx(uw, .05, .21, 0, i * sh, z, MAT.ohgdLine));
      if (st.glass) { const nl = Math.round(uw / 2.2), pw = uw / nl; for (let i = 0; i < nl; i++) g.add(bx(pw - .35, sh - .4, .08, -uw / 2 + pw / 2 + i * pw, uh - sh / 2, z + .07, MAT.ohgdGlass)); }
    }
    return outer;
  }
  const COL = { mo: 0xf26b1d, ro: 0xe3a51f, unit: 0x3b9bff };
  const PLAN_COL = { confirmed: 0x0891b2, ok: 0x22c55e, info: 0x22c55e, warn: 0xf59e0b, error: 0xef4444 };
  const SITE_COL = { ok: 0x22c55e, big: 0xfacc15, bad: 0xef4444, none: themeName === "dark" ? 0x56627a : 0x9aa3b2 };
  const vendorCol = o => o.order && o.order.vendor ? VENDOR_PAL[vendors.indexOf(o.order.vendor) % VENDOR_PAL.length] : 0x6b7280;
  const openGroup = new THREE.Group(); scene.add(openGroup);
  const hitboxes = [];
  for (const o of job.openings) {
    if (!o.el) continue;
    const el = o.el, n = el.outward, X = new THREE.Vector3().crossVectors(UP, n);
    const g = new THREE.Group(); g.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(X, UP, n));
    if (!el.openPivot) { el.openPivot = new THREE.Group(); el.openPivot.position.copy(el.P); openGroup.add(el.openPivot); }
    g.position.copy(W(el.a[0] + el.dir.x * o.u, el.a[1] + el.dir.z * o.u, 0)).sub(el.P); el.openPivot.add(g); o.n = n.clone();
    if (o.byOthers) { const u = makeUnit(o); u.position.y = o.s; g.add(u); continue; }
    o.g = g;
    const isDoor = o.kind !== "window", s = o.s;
    let moR = null, roR = null;
    if (o.struct === "block") {
      const mw = o.mo[0] / 12, mh = o.mo[1] / 12; moR = { x0: -mw / 2, x1: mw / 2, y0: s, y1: s + mh };
      if (o.ro) { const rw = o.ro[0] / 12, rh = o.ro[1] / 12, sb = isDoor ? 0 : (mh - rh) / 2; roR = { x0: -rw / 2, x1: rw / 2, y0: s + sb, y1: s + sb + rh }; }
    } else { const rw = o.ro[0] / 12, rh = o.ro[1] / 12; roR = { x0: -rw / 2, x1: rw / 2, y0: s, y1: s + rh }; }
    const base = roR || moR, uw = o.unit[0] / 12, uh = o.unit[1] / 12, uy = o.kind === "window" ? base.y0 + ((base.y1 - base.y0) - uh) / 2 : base.y0;
    const unR = { x0: -uw / 2, x1: uw / 2, y0: uy, y1: uy + uh };
    o.rects = { mo: moR, ro: roR, unit: unR }; const hole = moR || roR;
    const flagged = job.job.planOnly ? !!o.plan?.assumed : o.status === "error" || o.status === "warn";
    // frame in three parts: top = supplier, sides = plan vs order, bottom (sill) = site walk
    // drawn just outside the opening so it never sits on the dark window frame
    const z3 = .03, e = .09, X0 = hole.x0 - e, X1 = hole.x1 + e, Y0 = hole.y0 - e, Y1 = hole.y1 + e;
    const mkTop = segs([X0, Y1, z3, X1, Y1, z3], lmat(vendorCol(o), 5)),
      mkSides = segs([X0, Y0, z3, X0, Y1, z3, X1, Y0, z3, X1, Y1, z3], lmat(PLAN_COL[o.status] || PLAN_COL.ok, 5)),
      mkBot = segs([X0, Y0, z3, X1, Y0, z3], lmat(SITE_COL.none, 6));
    o.marks = [mkTop, mkSides, mkBot]; o.markBot = mkBot;
    for (const m of o.marks) { m.material.depthTest = true; g.add(m); }
    const hb = new THREE.Mesh(new THREE.PlaneGeometry(hole.x1 - hole.x0 + .4, hole.y1 - hole.y0 + .4), MAT.hit); hb.position.set(0, (hole.y0 + hole.y1) / 2, .06); hb.userData.o = o; g.add(hb); hitboxes.push(hb);
    // rough layer: PT bucks (block) or studs/header (frame)
    const lum = new THREE.Group(); g.add(lum); o.lum = lum;
    const add = (m, off) => { m.userData.home = m.position.clone(); m.userData.off = off; lum.add(m); };
    if (o.struct === "block" && roR) {
      const sb = roR.x0 - moR.x0, hd = moR.y1 - roR.y1, sl = roR.y0 - moR.y0, d = 3.5 / 12, z = -d / 2 - .04;
      add(bx(sb, moR.y1 - moR.y0, d, moR.x0 + sb / 2, (moR.y0 + moR.y1) / 2, z, MAT.buck), new THREE.Vector3(-2.2, 0, 3));
      add(bx(sb, moR.y1 - moR.y0, d, moR.x1 - sb / 2, (moR.y0 + moR.y1) / 2, z, MAT.buck), new THREE.Vector3(2.2, 0, 3));
      if (hd > .01) add(bx(roR.x1 - roR.x0, hd, d, 0, roR.y1 + hd / 2, z, MAT.buck), new THREE.Vector3(0, 2.2, 3));
      if (sl > .01) add(bx(roR.x1 - roR.x0, sl, d, 0, moR.y0 + sl / 2, z, MAT.buck), new THREE.Vector3(0, -2.2, 3));
    } else if (o.struct === "frame") {
      const d = T_FRAME + .04, z = -T_FRAME / 2, hh = 9.25 / 12, st = 1.5 / 12, top = roR.y1 + hh, bot = roR.y0 - st;
      for (const [x, ox] of [[roR.x0 - st / 2, -2.2], [roR.x0 - 1.5 * st, -2.6], [roR.x1 + st / 2, 2.2], [roR.x1 + 1.5 * st, 2.6]]) add(bx(st, top - bot + st, d, x, (top + bot) / 2 - st / 2, z, MAT.stud), new THREE.Vector3(ox, 0, 3));
      add(bx(roR.x1 - roR.x0 + 2 * st, hh, d, 0, roR.y1 + hh / 2, z, MAT.stud), new THREE.Vector3(0, 2.4, 3));
      add(bx(roR.x1 - roR.x0, st, d, 0, roR.y0 - st / 2, z, MAT.stud), new THREE.Vector3(0, -2.2, 3));
    }
    const un = new THREE.Group(); g.add(un); o.un = un;
    const u = makeUnit(o); u.position.y = unR.y0; u.userData.home = u.position.clone(); u.userData.off = new THREE.Vector3(0, 0, 5.5); un.add(u);
    // dimensions
    o.dims = {};
    const rects = [moR, roR, unR].filter(Boolean), outerTop = Math.max(...rects.map(r => r.y1)), outerRight = Math.max(...rects.map(r => r.x1));
    [["unit", unR, o.unit], ["ro", roR, o.ro], ["mo", moR, o.mo]].forEach(([k, r, size], idx) => {
      if (!r || !size) return;
      const dg = new THREE.Group(); g.add(dg); o.dims[k] = dg;
      const off = .5 + idx * .75, yL = outerTop + off, xL = outerRight + off, z = .08, tk = .13;
      dg.add(segs([r.x0, yL, z, r.x1, yL, z, r.x0, r.y1 + .05, z, r.x0, yL + .18, z, r.x1, r.y1 + .05, z, r.x1, yL + .18, z,
        r.x0 - tk, yL - tk, z, r.x0 + tk, yL + tk, z, r.x1 - tk, yL - tk, z, r.x1 + tk, yL + tk, z,
        xL, r.y0, z, xL, r.y1, z, r.x1 + .05, r.y0, z, xL + .18, r.y0, z, r.x1 + .05, r.y1, z, xL + .18, r.y1, z,
        xL - tk, r.y0 - tk, z, xL + tk, r.y0 + tk, z, xL - tk, r.y1 - tk, z, xL + tk, r.y1 + tk, z,
        r.x0, r.y0, z, r.x1, r.y0, z, r.x1, r.y0, z, r.x1, r.y1, z, r.x1, r.y1, z, r.x0, r.y1, z, r.x0, r.y1, z, r.x0, r.y0, z], lmat(COL[k], k === "unit" ? 2.4 : 2.8)));
      const tag = { mo: "MO", ro: "RO", unit: "UNIT" }[k];
      const lab = (txt, x, y) => { const d = document.createElement("div"); d.className = "vf-dim " + k; d.innerHTML = txt; const ob = new CSS2DObject(d); ob.position.set(x, y, z); dg.add(ob); };
      lab(`${frac(size[0])}<small>${tag} W</small>`, (r.x0 + r.x1) / 2, yL);
      lab(`${frac(size[1])}<small>${tag} H</small>`, xL, (r.y0 + r.y1) / 2 + (idx - 1) * .95);
    });
    const td = document.createElement("div"); td.className = "vf-otag " + o.struct + (flagged ? " flag-" + o.status : ""); td.innerHTML = esc(o.id) + (flagged ? "<em>!</em>" : "");
    td.addEventListener("click", e => { e.stopPropagation(); select(o); });
    const to = new CSS2DObject(td); to.center.set(.5, 1); to.position.set(0, Y1, z3); g.add(to); o.tagObj = to; o.tagEl = td;
  }

  const OPS = job.openings.filter(o => !o.byOthers);   // what the crew actually verifies

  /* ---------------- walk order: clockwise from the opening left of the front door ---------------- */
  // Standing outside facing any wall, "to my left" is clockwise seen from above (plan north up).
  const PERIM = (() => {
    const segs = []; let acc = 0, area = 0;
    for (let i = 0; i < POLY.length; i++) { const a = POLY[i], b = POLY[(i + 1) % POLY.length], L = Math.hypot(b[0] - a[0], b[1] - a[1]); segs.push({ a, b, L, s: acc }); acc += L; area += a[0] * b[1] - b[0] * a[1]; }
    return { segs, total: acc, cw: area > 0 }; // plan y points down, so area > 0 == clockwise
  })();
  function perimAt([x, y]) {
    let best = 1e9, bp = 0;
    for (const sg of PERIM.segs) { const dx = sg.b[0] - sg.a[0], dy = sg.b[1] - sg.a[1]; let t = ((x - sg.a[0]) * dx + (y - sg.a[1]) * dy) / (sg.L * sg.L); t = Math.max(0, Math.min(1, t)); const d = Math.hypot(x - sg.a[0] - dx * t, y - sg.a[1] - dy * t); if (d < best - 1e-6) { best = d; bp = sg.s + t * sg.L; } }
    return PERIM.cw ? bp : PERIM.total - bp;
  }
  const startO = OPS.find(o => o.id === (job.walk && job.walk.start)) || OPS.find(o => o.kind === "door" && /entry|front/i.test(o.name)) || OPS[0];
  const walkOrder = (() => {
    if (!startO) return [];
    const P = PERIM.total, pd = perimAt(startO.at);
    return OPS.filter(o => o.g).map(o => { let d = (perimAt(o.at) - pd + P) % P; if (d < .05 || d > P - .05) d = P + (o === startO ? 0 : .01); return { o, d }; })
      .sort((a, b) => a.d - b.d || a.o.s - b.o.s).map(x => x.o);
  })();
  if (opts.thumbnail) {
    // Render just the buildings. No DOM labels, walk state, order details or prices.
    for (const o of OPS) if (o.g) {
      for (const d of Object.values(o.dims)) d.visible=false;
      for (const mark of o.marks) mark.visible=false;
      o.lum.visible=false;
    }
    elevLabels.forEach(l=>l.visible=false);
    const w=840,h=460;
    renderer.setPixelRatio(1); renderer.setSize(w,h);
    const cam = new THREE.OrthographicCamera(-1,1,1,-1,.1,1200);
    cam.position.copy(HOME_DIR).multiplyScalar(200);cam.lookAt(0,0,0);cam.updateMatrixWorld();
    const pts = M.outline.flatMap(([x,y])=>[W(x,y),W(x,y,22)]);
    const bounds=new THREE.Box3().setFromPoints(pts.map(p=>p.applyMatrix4(cam.matrixWorldInverse)));
    const size=bounds.getSize(new THREE.Vector3()), center=bounds.getCenter(new THREE.Vector3());
    const half=Math.max(size.x/w,size.y/h)*.545;
    cam.left=center.x-w*half;cam.right=center.x+w*half;cam.bottom=center.y-h*half;cam.top=center.y+h*half;
    cam.updateProjectionMatrix();
    scene.fog=null;
    renderer.render(scene,cam);
    const preview=renderer.domElement.toDataURL("image/webp",.9);
    disposed=true; controls.dispose(); disposers.forEach(f=>f());
    scene.traverse(o=>{o.geometry?.dispose(); o.material?.map?.dispose();o.material?.dispose?.();});
    renderer.dispose();renderer.forceContextLoss();root.replaceChildren();
    return preview;
  }
  const interior=M.interior?.doors?.length ? (await import("./interior.js")).drawInterior(THREE,M.interior,W) : null;
  if(interior){interior.group.visible=false;scene.add(interior.group);}
  let inside=false;
  const insideEl=$(".vf-inside");
  function leaveInside(){
    if(!inside)return;
    inside=false;
    $(".vf").classList.remove("inside");
    insideEl.hidden=true;
    interior.highlight(null);
    ghostables.forEach(m=>m.visible=true);
    viewButtons();invalidate();
  }
  function showInside(id){
    if(!interior)return;
    if(!inside){
      if(unboxed||tweens.has("fold"))setUnboxed(false,true);
      overview();list.classList.remove("show");list.classList.add("hide");
      topView=false;inside=true;
      $(".vf").classList.add("inside");
      roofGroup.visible=false; $('[data-vf="roof"]').classList.remove("on");
      ghostables.forEach(m=>m.visible=false);
      viewButtons();invalidate();
    }
    const d=interior.doors.get(id);
    const keys=[...interior.doors.keys()];
    const i=keys.indexOf(id);
    insideEl.hidden=false;
    insideEl.innerHTML=`<div><b>${keys.length} interior doors</b><span>Supply only · Installed by others</span></div>
      <div><button data-door-step="-1" aria-label="Previous door">‹</button>
      <select aria-label="Find interior door"><option value="">All rooms</option>${[...interior.doors.values()].map(o=>`<option value="${o.id}" ${o===d?"selected":""}>${o.id} · ${esc(o.room)}</option>`).join("")}</select>
      <button data-door-step="1" aria-label="Next door">›</button></div>
      <small>${d ? esc(d.type)+" · "+(d.width&&d.height?d.width+'″ × '+d.height+'″ nominal':"Verify size on plan"):"Select a door to inspect · "+esc(M.interior.sheet)}</small>`;
    insideEl.querySelector("select").onchange=e=>showInside(e.target.value);
    insideEl.querySelectorAll("button").forEach(b=>b.onclick=()=>showInside(keys[((i<0 && b.dataset.doorStep==="-1"?0:i)+Number(b.dataset.doorStep)+keys.length)%keys.length]));
    interior.highlight(id);
    const target=d?W(...d.at,4):W(CX,CY,3);
    const dir=new THREE.Vector3(-.16,1,.035).normalize();
    const pos=d ? target.clone().addScaledVector(dir,size().w<650?30:24) : fitPos(target,dir,HOME_PTS,65);
    if(!d)pos.sub(target).multiplyScalar(size().w<650?1.2:1.1).add(target);
    updateView();flyTo(pos,target,550);
  }
  /* ---- floor plan overlay ---- */
  const planMod = M.plan || opts.savePlan ? await import("./plan.js") : null;
  const LEVEL_KEY = "anchor_verify_plan_level";
  let planLevel = (() => { try { const v = Number(localStorage.getItem(LEVEL_KEY)); return v >= .1 && v <= 1 ? v : .82; } catch (_) { return .82; } })();
  const planMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({
    transparent: true, opacity: planLevel, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 }));
  planMesh.rotation.x = -Math.PI / 2; planMesh.visible = false; planMesh.renderOrder = 1; scene.add(planMesh);
  let planReady = false;
  function setPlan(plan) {
    planReady = false;
    if (!plan || !planMod || !/^data:image\/(webp|jpeg|png);base64,/.test(plan.src || "") || ![plan.x, plan.y, plan.w, plan.h].every(Number.isFinite)) return Promise.resolve(false);
    return new Promise(res => {
      const img = new Image();
      img.onload = () => {
        if (disposed) return res(false);
        const tex = new THREE.CanvasTexture(planMod.keyPlan(img, undefined, 1));
        tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
        const old = planMesh.material.map; planMesh.material.map = tex; planMesh.material.needsUpdate = true; if (old) old.dispose();
        planMesh.scale.set(plan.w, plan.h, 1);
        planMesh.position.copy(W(plan.x + plan.w / 2, plan.y + plan.h / 2, -0.015));
        planReady = true; invalidate(); res(true);
      };
      img.onerror = () => res(false);
      img.src = plan.src;
    });
  }
  setPlan(M.plan);
  const planMsg = $(".vf-plan-msg");
  function planNote(t, ms) { planMsg.textContent = t || ""; planMsg.hidden = !t; clearTimeout(planNote.t); if (t && ms) planNote.t = setTimeout(() => { if (!disposed) planMsg.hidden = true; }, ms); }
  function setPlanOn(v) {
    planOn = v; try { localStorage.setItem(PLAN_KEY, v ? "on" : "off"); } catch (_) {}
    $('[data-vf="plan"]')?.classList.toggle("on", v);
    // Turning it on should show it: take the roof off unless already looking from above.
    if (v && roofGroup.visible && !topView && !inside) { roofGroup.visible = false; $('[data-vf="roof"]').classList.remove("on"); }
    if (bp) syncPlanChip();
    invalidate();
  }
  async function addPlan(file) {
    const btn = $('[data-vf="addplan"]');
    try {
      if (!file) return;
      if (file.size > 60 * 1024 * 1024) throw new Error("That PDF is over 60 MB.");
      btn.disabled = true; planNote("Reading plan…");
      const pdfjs = await opts.loadPdf();
      const plan = await planMod.planFromPdf(pdfjs, file, M, t => planNote(t));
      if (disposed) return;
      await opts.savePlan(plan);
      M.plan = plan; await setPlan(plan); placePaper(); BP_PTS.push(W(plan.x, plan.y), W(plan.x + plan.w, plan.y + plan.h));
      const pb = $('[data-vf="plan"]'); pb.hidden = false; btn.textContent = "Replace floor plan";
      setPlanOn(true); $('[data-vf="top"]').click();
      planNote("Floor plan added · page " + plan.page, 4000);
    } catch (e) { console.error("[verify] plan", e); planNote(e.message || "Could not add the floor plan.", 7000); }
    finally { if (!disposed) btn.disabled = false; }
  }

  const planFile = $("[data-plan-file]");
  if (planFile) on(planFile, "change", () => { const f = planFile.files[0]; planFile.value = ""; addPlan(f); });

  /* ---- elevation tour: face each side of the house in turn ---- */
  let elevAt = -1;
  const TOUR_PTS = M.outline.flatMap(p => [W(p[0], p[1], 0), W(p[0], p[1], 20)]);
  const cap = t => t.toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
  const elevEl = $(".vf-tour");
  function leaveElev() {
    if (elevAt < 0) return;
    elevAt = -1; elevEl.hidden = true; $(".vf").classList.remove("touring"); viewButtons();
  }
  function showElev(i) {
    if (!ELEVS.length) return;
    if (elevAt < 0) {
      if (inside) leaveInside();
      if (unboxed || tweens.has("fold")) setUnboxed(false, true);
      overview(); list.classList.remove("show"); list.classList.add("hide");
      roofGroup.visible = true; $('[data-vf="roof"]').classList.add("on");
    }
    elevAt = (i + ELEVS.length) % ELEVS.length;
    const e = ELEVS[elevAt];
    elevEl.hidden = false; $(".vf").classList.add("touring");
    elevEl.innerHTML = `<div><b>${esc(cap(e.t))} elevation</b><span>${elevAt + 1} of ${ELEVS.length}</span></div>
      <div><button data-elev-step="-1" aria-label="Previous elevation">‹</button>
      <select aria-label="Choose elevation">${ELEVS.map((o, k) => `<option value="${k}" ${k === elevAt ? "selected" : ""}>${esc(cap(o.t))}</option>`).join("")}</select>
      <button data-elev-step="1" aria-label="Next elevation">›</button></div>`;
    elevEl.querySelector("select").onchange = ev => showElev(Number(ev.target.value));
    elevEl.querySelectorAll("button").forEach(b => b.onclick = () => showElev(elevAt + Number(b.dataset.elevStep)));
    viewButtons();
    const T = HOME_T.clone(); T.y = 7;
    const dir = new THREE.Vector3(e.n[0], .2, e.n[1]).normalize();
    updateView(); flyTo(fitPos(T, dir, TOUR_PTS, 30), T, 700);
  }

  /* ---- Blueprint mode: locked top-down plan you slide with one finger ---- */
  var bpPins = null, fixOnly = false;
  let bp = false, modelHidden = false, bpSaved = null, bpNear = 8, bpFar = 200, zoomDrag = false, bpRot = 0, lastTap = null;
  // straight down, turned bpRot quarter-turns; screen "down" points along the tiny horizontal lean
  const bpDir = (r = bpRot) => new THREE.Vector3(Math.sin(r * Math.PI / 2) * .001, 1, Math.cos(r * Math.PI / 2) * .001).normalize();
  const bpDown = () => new THREE.Vector3(Math.sin(bpRot * Math.PI / 2), 0, Math.cos(bpRot * Math.PI / 2));
  const bpRight = () => new THREE.Vector3(Math.cos(bpRot * Math.PI / 2), 0, -Math.sin(bpRot * Math.PI / 2));
  const VIEW_KEY = "anchor_verify_bpview_" + job.job.slug;
  function saveBpView() {
    if (!bp) return;
    const T = controls.target;
    try { localStorage.setItem(VIEW_KEY, JSON.stringify({ x: +T.x.toFixed(2), z: +T.z.toFixed(2), d: +camDist().toFixed(2), r: bpRot })); } catch (_) {}
  }
  const loadBpView = () => { try { const v = JSON.parse(localStorage.getItem(VIEW_KEY)); return v && [v.x, v.z, v.d].every(Number.isFinite) ? v : null; } catch (_) { return null; } };
  const bpBar = $(".vf-bpbar"), zoomEl = $(".vf-zoom"), ztrack = $(".vf-ztrack");
  const BP_PTS = M.outline.map(p => W(p[0], p[1], 0)).concat(M.plan ? [W(M.plan.x, M.plan.y), W(M.plan.x + M.plan.w, M.plan.y + M.plan.h)] : []);
  // a light sheet under the floor plan wherever it shows, so the lines read in every theme — outside
  // the house too (lanai, slider pockets). It lies on the ground under the floor slab, which covers it
  // indoors; drawn after the ground without writing depth, so the shadow layer above never flickers on it.
  const paper = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: themeName === "dark" ? 0xe9e6de : 0xffffff, toneMapped: false, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
  paper.rotation.x = -Math.PI / 2; paper.visible = false; paper.renderOrder = 1; scene.add(paper);
  function placePaper() { const P = M.plan; if (!P) return; paper.scale.set(P.w + 6, P.h + 6, 1); paper.position.copy(W(P.x + P.w / 2, P.y + P.h / 2, -0.465)); }
  placePaper();
  const camDist = () => camera.position.distanceTo(controls.target);
  const zoomT = d => Math.max(0, Math.min(1, Math.log(bpFar / d) / Math.log(bpFar / bpNear)));
  function syncZoom() {
    if (!bp) return;
    const t = zoomT(camDist());
    ztrack.style.setProperty("--z", t.toFixed(4)); ztrack.setAttribute("aria-valuenow", Math.round(t * 100));
  }
  function zoomTo(t, animate) {
    t = Math.max(0, Math.min(1, t));
    const d = bpFar * Math.pow(bpNear / bpFar, t), dir = camera.position.clone().sub(controls.target).normalize();
    const pos = controls.target.clone().addScaledVector(dir, d);
    if (animate) flyTo(pos, controls.target.clone(), 260); else { tweens.delete("cam"); camera.position.copy(pos); }
    syncZoom(); invalidate();
  }
  function bpFitView() {
    const T = HOME_T.clone(); T.y = 0;
    const dir = bpDir();
    let pos = fitPos(T, dir, BP_PTS, 30);
    // phones: the zoom column takes the right edge, so fit the house (and its pins) into the space left of it
    const sz = size();
    if (sz.w <= 820) {
      const col = 64, d = pos.distanceTo(T) * sz.w / (sz.w - col - 24), perPx = 2 * d * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / sz.h;
      T.addScaledVector(bpRight(), col / 2 * perPx); pos = T.clone().addScaledVector(dir, d);
    }
    bpFar = Math.max(60, pos.distanceTo(T) * 1.7); bpNear = 7;
    controls.minDistance = bpNear * .95; controls.maxDistance = bpFar * 1.02;
    return { pos, T };
  }
  function bpFit() { const v = bpFitView(); flyTo(v.pos, v.T, 600); }
  // quarter-turn about the current centre, keeping the zoom
  function bpTurn() {
    const a0 = bpRot, d = camDist(), wasFit = zoomT(d) < .15, T0 = controls.target.clone();
    bpRot = (bpRot + 3) % 4;   // a quarter-turn anticlockwise: the front (drawn on the left) comes to the bottom first
    const fit = wasFit ? bpFitView() : null;   // zoomed out: re-fit the house for its new shape on screen
    tweens.delete("cam");
    tween("turn", 480, k => {
      const e = ease.io(k);
      if (fit) controls.target.lerpVectors(T0, fit.T, e);
      camera.position.copy(controls.target).addScaledVector(bpDir(a0 - e), fit ? d + (fit.pos.distanceTo(fit.T) - d) * e : d);
    }, saveBpView);
    invalidate();
  }
  // double-tap: zoom in on the tapped spot (or back out to the whole house when fully in)
  function bpDoubleTap() {
    const P = new THREE.Vector3(); if (!ray.ray.intersectPlane(GROUND, P)) return;
    const d0 = camDist(), t0 = zoomT(d0);
    if (t0 > .93) { bpFit(); return; }
    const t1 = Math.min(1, t0 + .25), d1 = bpFar * Math.pow(bpNear / bpFar, t1), k = d1 / d0;
    const T = P.clone().lerp(controls.target, k); T.y = controls.target.y;
    flyTo(T.clone().addScaledVector(camera.position.clone().sub(controls.target).normalize(), d1), T, 320);
  }
  function setPlanLevel(v) {
    planLevel = Math.max(.1, Math.min(1, v)); planMesh.material.opacity = planLevel;
    try { localStorage.setItem(LEVEL_KEY, String(planLevel)); } catch (_) {}
    if (!planOn) setPlanOn(true);
    syncLevel(); invalidate();
  }
  function syncLevel() {
    const box = zoomEl.querySelector(".vf-bplevel"); if (!box) return;
    const pct = Math.round(planLevel * 100);
    box.querySelector("input").value = pct; box.querySelector("output").textContent = pct + "%";
  }
  function showLevel(v) {
    const box = zoomEl.querySelector(".vf-bplevel"), b = zoomEl.querySelector('[data-bp="level"]'); if (!box) return;
    box.hidden = !v; b.classList.toggle("on", v); b.setAttribute("aria-expanded", String(v));
    if (v) syncLevel();
  }
  function setModelHidden(v) {
    modelHidden = v && !!M.plan;
    slab.visible = wallGroup.visible = openGroup.visible = !modelHidden;
    for (const m of ghostables) m.visible = !modelHidden;
    if (modelHidden && !planOn) setPlanOn(true);
    const b = bpBar.querySelector('[data-bp="model"]');
    if (b) { b.setAttribute("aria-pressed", String(modelHidden)); b.classList.toggle("on", modelHidden); b.querySelector("span").textContent = modelHidden ? "Show house" : "Hide house"; }
    $(".vf").classList.toggle("bp-plain", modelHidden);
    invalidate();
  }
  function syncPlanChip() {
    const pb = bpBar.querySelector('[data-bp="plan"]'), mb = bpBar.querySelector('[data-bp="model"]');
    if (pb) { pb.hidden = !M.plan; pb.setAttribute("aria-pressed", String(planOn)); pb.classList.toggle("on", planOn); }
    if (mb) mb.hidden = !M.plan;
    const lb = zoomEl.querySelector('[data-bp="level"]'); if (lb) lb.hidden = !M.plan;
  }
  function syncPins() {
    if (!bpPins) return;
    let nBad = 0;
    for (const p of bpPins) {
      const k = siteKey(walkState.results[p.o.id]); if (k === "bad") nBad++;
      p.el.className = "vf-pin s-" + k + (p.o === pinSel ? " sel" : "");
      p.el.setAttribute("aria-label", `${p.o.id}, ${p.o.room || p.o.name}, ${STATUS_TXT[k]}`);
      p.obj.visible = bp && (!fixOnly || k === "bad");
    }
    const fb = bpBar.querySelector('[data-bp="fix"] em'); if (fb) { fb.textContent = nBad; fb.classList.toggle("zero", !nBad); }
    if (pinSel && !card.hidden) renderCard();
    invalidate();
  }
  function enterBlueprint() {
    if (inside) leaveInside(); leaveElev();
    if (unboxed || tweens.has("fold")) setUnboxed(false, true);
    overview(); list.classList.remove("show"); list.classList.add("hide");
    topView = true; viewButtons();
    roofGroup.visible = false; $('[data-vf="roof"]').classList.remove("on");
    if (!bp) {
      bpSaved = { L: controls.mouseButtons.LEFT, T1: controls.touches.ONE, T2: controls.touches.TWO, min: controls.minDistance, max: controls.maxDistance };
      bp = true;
      controls.enableRotate = false;
      controls.mouseButtons.LEFT = THREE.MOUSE.PAN; controls.touches.ONE = THREE.TOUCH.PAN; controls.touches.TWO = THREE.TOUCH.DOLLY_PAN;
      $(".vf").classList.add("blueprint"); bpBar.hidden = false; zoomEl.hidden = false;
    }
    syncPlanChip(); syncPins();
    const saved = loadBpView();
    if (saved) {
      bpRot = ((saved.r | 0) % 4 + 4) % 4;
      bpFitView();
      const T = new THREE.Vector3(saved.x, 0, saved.z), d = Math.max(bpNear, Math.min(bpFar, saved.d));
      flyTo(T.clone().addScaledVector(bpDir(), d), T, 600);
    } else bpFit();
  }
  function leaveBlueprint() {
    if (!bp) return;
    saveBpView(); clearTimeout(saveBpT); showLevel(false);
    bp = false; if (modelHidden) setModelHidden(false);
    setMeasuring(false); closeCard(); syncPins();
    controls.enableRotate = true;
    Object.assign(controls.mouseButtons, { LEFT: bpSaved.L }); Object.assign(controls.touches, { ONE: bpSaved.T1, TWO: bpSaved.T2 });
    controls.minDistance = bpSaved.min; controls.maxDistance = bpSaved.max;
    $(".vf").classList.remove("blueprint"); bpBar.hidden = true; zoomEl.hidden = true;
    topView = false; viewButtons(); invalidate();
  }
  // opening pins coloured by the site walk; tap one for its card
  const card = $(".vf-bpcard"), bpHint = $(".vf-bphint"), findSel = $("[data-bp-find]");
  let pinSel = null, measuring = false, mPts = [];
  const pinGroup = new THREE.Group(), mGroup = new THREE.Group(); scene.add(pinGroup, mGroup);
  const GROUND = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const pinPos = o => W(o.el.a[0] + o.el.dir.x * o.u, o.el.a[1] + o.el.dir.z * o.u, 0).addScaledVector(o.n, 1.6).setY(.1);
  const STATUS_TXT = { ok: "Verified", big: "Verified · opening bigger than plan", bad: "Needs fixing", none: "Not checked yet" };
  bpPins = OPS.filter(o => o.el && o.n).map(o => {
    const el = document.createElement("button"); el.type = "button"; el.className = "vf-pin"; el.textContent = o.id;
    el.addEventListener("click", e => { e.stopPropagation(); if (!measuring) openPin(o, false); });
    const obj = new CSS2DObject(el); obj.position.copy(pinPos(o)); obj.visible = false; pinGroup.add(obj);
    return { o, obj, el };
  });
  findSel.innerHTML = `<option value="">Find an opening…</option>` + [["Doors", o => o.kind !== "window"], ["Windows", o => o.kind === "window"]].map(([lab, f]) => {
    const list = OPS.filter(o => o.el && f(o)); return list.length ? `<optgroup label="${lab}">${list.map(o => `<option value="${esc(o.id)}">${esc(o.id)} · ${esc(o.room || o.name)}</option>`).join("")}</optgroup>` : "";
  }).join("");
  function renderCard() {
    const o = pinSel; if (!o) { card.hidden = true; return; }
    const r = walkState.results[o.id], k = siteKey(r);
    const why = k === "bad" ? reasonsOf(r).map(t => REASON_LABEL[t] || "Other") : [];
    const sizes = [["Masonry", o.mo], ["Rough", o.ro], ["Unit", o.unit]].filter(x => x[1]).map(([l, z]) => `<div><small>${l}</small><b>${pair(z)}</b></div>`).join("");
    card.innerHTML = `<div class="h"><span class="vf-pin s-${k}">${esc(o.id)}</span><div class="t"><b>${esc(o.room || o.name)}</b><span class="st s-${k}">${STATUS_TXT[k]}</span></div><button class="x" data-bpc="close" aria-label="Close">×</button></div>
      ${why.length ? `<div class="why">${why.map(esc).join(" · ")}</div>` : ""}${r?.note ? `<div class="note">${esc(r.note)}</div>` : ""}
      <div class="sz">${sizes}</div>${r && (r.w || r.h) ? `<div class="meas">Measured on site: ${esc(r.w || "?")}" × ${esc(r.h || "?")}"</div>` : ""}
      <button class="go" data-bpc="open">Open in 3D</button>`;
    card.hidden = false;
  }
  function openPin(o, fly) {
    pinSel = o; syncPins(); renderCard();
    if (fly) {
      const T = pinPos(o).setY(0), d = Math.max(controls.minDistance * 1.05, bpFar / 1.7 * .42), sz = size();
      // phones: the card covers the lower half, so put the opening in the upper part of the screen
      if (sz.w <= 820) T.addScaledVector(bpDown(), sz.h * .25 * 2 * d * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / sz.h);
      flyTo(T.clone().addScaledVector(bpDir(), d), T, 650);
    }
  }
  function closeCard() { if (!pinSel) return; pinSel = null; card.hidden = true; syncPins(); invalidate(); }
  function hint(t) { bpHint.hidden = !t; bpHint.textContent = t || ""; }
  function clearMeasure() {
    mPts = [];
    for (const c of [...mGroup.children]) { mGroup.remove(c); c.geometry?.dispose(); if (c.material) { lineMats.splice(lineMats.indexOf(c.material) >>> 0, 1); c.material.dispose(); } }
    invalidate();
  }
  function setMeasuring(v) {
    measuring = v; clearMeasure();
    const b = bpBar.querySelector('[data-bp="measure"]'); b.classList.toggle("on", v); b.setAttribute("aria-pressed", String(v));
    $(".vf").classList.toggle("measuring", v);
    if (v) closeCard();
    hint(v ? "Tap the first point" : "");
  }
  function measureTap() {
    const P = new THREE.Vector3(); if (!ray.ray.intersectPlane(GROUND, P)) return;
    if (mPts.length >= 2) clearMeasure();
    const len = (a, b) => ftin(Math.round(a.distanceTo(b) * 24) / 2);   // nearest 1/2 inch
    P.y = .12; mPts.push(P);
    const dot = document.createElement("div"); dot.className = "vf-meas dot"; const d = new CSS2DObject(dot); d.position.copy(P); mGroup.add(d);
    if (mPts.length === 2) {
      const [a, b] = mPts, mat = lmat(0xf5b301, 4), sz = size(); mat.resolution.set(sz.w, sz.h);
      const line = segs([a.x, a.y, a.z, b.x, b.y, b.z], mat); mGroup.add(line);
      const lab = document.createElement("div"); lab.className = "vf-meas lab"; lab.textContent = len(a, b);
      const lo = new CSS2DObject(lab); lo.position.copy(a).lerp(b, .5); mGroup.add(lo);
      hint(len(a, b) + " · tap to measure again");
    } else hint("Tap the second point");
    invalidate();
  }
  on(card, "click", e => {
    const k = e.target.closest("[data-bpc]")?.dataset.bpc; if (!k) return;
    if (k === "close") closeCard();
    else if (k === "open") { const o = pinSel; closeCard(); leaveBlueprint(); select(o); }
  });
  on(findSel, "change", () => {
    const o = OPS.find(x => x.id === findSel.value); findSel.value = ""; if (!o) return;
    if (measuring) setMeasuring(false);
    if (fixOnly && siteKey(walkState.results[o.id]) !== "bad") setFixOnly(false);
    openPin(o, true);
  });
  function setFixOnly(v) { fixOnly = v; const b = bpBar.querySelector('[data-bp="fix"]'); b.classList.toggle("on", v); b.setAttribute("aria-pressed", String(v)); syncPins(); invalidate(); }
  let saveBpT = 0;
  on(controls, "change", () => { syncZoom(); if (bp) { clearTimeout(saveBpT); saveBpT = setTimeout(saveBpView, 500); } });
  on(bpBar, "click", e => {
    const b = e.target.closest("[data-bp]"); if (!b) return;
    const k = b.dataset.bp;
    if (k === "fit") bpFit();
    else if (k === "model") setModelHidden(!modelHidden);
    else if (k === "measure") setMeasuring(!measuring);
    else if (k === "fix") { setFixOnly(!fixOnly); if (fixOnly && pinSel && siteKey(walkState.results[pinSel.id]) !== "bad") closeCard(); }
    else if (k === "done") { leaveBlueprint(); goHome(); }
  });
  on(zoomEl, "click", e => {
    const t = e.target.closest("[data-bp]")?.dataset.bp;
    if (t === "fit") { bpFit(); return; }
    if (t === "rot") { bpTurn(); return; }
    if (t === "level") { showLevel(zoomEl.querySelector(".vf-bplevel").hidden); return; }
    const b = e.target.closest("[data-bp-zoom]"); if (b) zoomTo(zoomT(camDist()) + Number(b.dataset.bpZoom) * .14, true);
  });
  const levelIn = zoomEl.querySelector(".vf-bplevel input");
  if (levelIn) on(levelIn, "input", () => setPlanLevel(Number(levelIn.value) / 100));
  const zoomAt = e => { const r = ztrack.getBoundingClientRect(); zoomTo(1 - (e.clientY - r.top) / r.height, false); };
  on(ztrack, "pointerdown", e => { zoomDrag = true; ztrack.setPointerCapture(e.pointerId); zoomAt(e); e.preventDefault(); });
  on(ztrack, "pointermove", e => { if (zoomDrag) zoomAt(e); });
  on(ztrack, "pointerup", () => { zoomDrag = false; });
  on(ztrack, "pointercancel", () => { zoomDrag = false; });
  on(ztrack, "keydown", e => { const k = { ArrowUp: .05, ArrowRight: .05, ArrowDown: -.05, ArrowLeft: -.05 }[e.key]; if (k) { zoomTo(zoomT(camDist()) + k, false); e.preventDefault(); } });

  const WKEY = "anchor_verify_walk_" + job.job.slug;
  let walkState = (() => { try { const v = JSON.parse(localStorage.getItem(WKEY)) || {}; return { mode: v.mode || "mo", i: v.i || 0 }; } catch (_) { return { mode: "mo", i: 0 }; } })();
  walkState.results = store.results || {};
  let walking = false;
  const saveWalk = () => { try { localStorage.setItem(WKEY, JSON.stringify({ mode: walkState.mode, i: walkState.i })); } catch (_) {} };
  const persistT = {};
  const persist = (id, delay = 0) => {   // push one opening's result to the store (debounced for typing)
    clearTimeout(persistT[id]);
    persistT[id] = setTimeout(() => { try { store.save(id, walkState.results[id] || null); } catch (e) { console.warn("[verify] save", e); } }, delay);
  };
  const syncEl = $("[data-vf-sync]");
  try { store.onStatus(st => { syncEl.hidden = !st; syncEl.className = "vf-sync " + (st || ""); syncEl.textContent = st === "saving" ? "Saving…" : st === "saved" ? "✓ Saved" : st === "offline" ? "Offline · will sync" : st === "error" ? "Not saved" : ""; }); } catch (_) {}
  const LBL = { mo: "Masonry", ro: "Rough", unit: "Unit" };
  const sizeOf = (o, k) => k === "unit" ? o.unit : o[k];
  function modeFor(o, want) { if (want === "mo" && !o.mo) return "ro"; if (want === "ro" && !o.ro) return o.mo ? "mo" : "unit"; return want; }
  // "right, but bigger": how much over the target size, from the measured size saved with the ✓
  function bigOf(o, r) {
    if (!r || r.status !== "ok" || !(r.tags || []).includes("oversize")) return null;
    const sz = sizeOf(o, r.mode || modeFor(o, walkState.mode)); if (!sz) return null;
    const dw = Math.max(0, (parseIn(r.w) ?? sz[0]) - sz[0]), dh = Math.max(0, (parseIn(r.h) ?? sz[1]) - sz[1]);
    return dw || dh ? { dw, dh } : null;
  }
  function bigText(o, b, short, mode = walkState.results[o.id]?.mode) {
    if (!short && !canBuck(o, mode)) return "Check framing · " + bigText(o, b, true);
    const p = [];
    if (b.dw) p.push(short ? `W +${frac(b.dw)}` : `W +${frac(b.dw)} → ${frac(b.dw / 2)} each side`);
    if (b.dh) p.push(short ? `H +${frac(b.dh)}` : `H +${frac(b.dh)} → ${frac(b.dh)} ${o.kind === "window" ? "at the head or sill" : "at the head"}`);
    return p.join(short ? ", " : " · ");
  }
  const siteKey = r => !r || !r.status ? "none" : r.status === "bad" ? "bad" : (r.tags || []).includes("oversize") ? "big" : "ok";
  function decorate() {
    for (const o of OPS) {
      const r = walkState.results[o.id];
      if (o.markBot) o.markBot.material.color.set(SITE_COL[siteKey(r)]);
      if (!o.tagEl) continue; o.tagEl.classList.toggle("w-ok", r?.status === "ok"); o.tagEl.classList.toggle("w-bad", r?.status === "bad");
    }
    tally(); syncPins();
    if (typeof renderSup === "function") renderSup();
  }

  /* ---------------- state / UI ---------------- */
  const L = { mo: true, ro: true, unit: true };
  let selected = null, showTags = true, tab = "3d";
  const tweens = new Map();
  const tween = (key, dur, fn, done) => tweens.set(key, { t0: performance.now(), dur, fn, done });
  const ease = { io: k => k < .5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2, back: k => { const c1 = 1.4, c3 = c1 + 1; return 1 + c3 * Math.pow(k - 1, 3) + c1 * Math.pow(k - 1, 2); }, in: k => k * k * k };
  const setVis = (g, v) => { g.visible = v; g.traverse(c => { if (c.isCSS2DObject) c.visible = v; }); };
  const faceName = n => Math.abs(n.x) > Math.abs(n.z) ? (n.x < 0 ? "Front" : "Rear") : (n.z < 0 ? "Left side" : "Right side");

  // Check both faces of every extruded wall once, before the user can
  // unbox it or hide the roof. Never trim masonry or openings to hide a gap.
  for (const el of elements) {
    const at = ([f,h],offset) => W(el.a[0]+el.dir.x*f*el.L,el.a[1]+el.dir.z*f*el.L,h).addScaledVector(el.inward,offset);
    const offsets = el.centered ? [-el.t/2,el.t/2] : [0,el.t];
    for (let i=1; i<el.top.length; i++) {
      const gap = offsets.some(t => roofGap(at(el.top[i-1],t),at(el.top[i],t),surfaces) !== null);
      if (!gap) continue;
      const ids = job.openings.filter(o=>o.el===el).map(o=>o.id);
      const where = ids.length ? ids.join(", ") : "wall "+(elements.indexOf(el)+1);
      roofWarnings.push(`${faceName(el.outward)} · ${where} · Check roof coverage above the ${el.mat === "block" ? "block" : "framed"} wall.`);
      break;
    }
  }

  const report = $("[data-roof-report]"), count = $("[data-roof-count]");
  if (roofWarnings.length) $(".vf-morebtn").insertAdjacentHTML("beforeend", '<span class="vf-badge" title="Check roof coverage">!</span>');
  count.hidden = !roofWarnings.length;
  count.textContent = String(roofWarnings.length);
  report.innerHTML = `<h3>Roof checks</h3>
    ${roofWarnings.length ? '<b class="warn">Check against the plans</b>'+roofWarnings.map(text=>`<p class="vf-warnbox">${esc(text)}</p>`).join("") : '<p>No exposed wall tops or dormer alignment issues detected.</p>'}
    ${roofNotes.length ? '<b>Adjusted in this view</b><ul class="vf-mute">'+roofNotes.map(text=>`<li>${esc(text)}</li>`).join("")+'</ul>' : ""}
    <p class="vf-mute">Check the roof against the elevations. Opening locations, masonry heights and saved plans are unchanged.</p>`;

  function flyPieces(grp, show, key) {
    const kids = grp.children; grp.visible = true;
    const from = kids.map(c => show ? c.userData.home.clone().add(c.userData.off) : c.position.clone());
    const to = kids.map(c => show ? c.userData.home.clone() : c.userData.home.clone().add(c.userData.off));
    kids.forEach((c, i) => c.position.copy(from[i]));
    tween(key, show ? 620 : 320, k => { const e = show ? ease.back(k) : ease.in(k); kids.forEach((c, i) => c.position.lerpVectors(from[i], to[i], e)); }, () => { if (!show) grp.visible = false; kids.forEach(c => c.position.copy(c.userData.home)); });
  }
  function applyLayers(changed) {
    const sizeWidth = size().w;
    for (const o of OPS) {
      if (!o.g) continue; const sel = o === selected;
      for (const [k, grp] of [["ro", o.lum], ["unit", o.un]]) {
        if (sel && changed === k) flyPieces(grp, L[k], o.id + k);
        else { tweens.delete(o.id + k); grp.children.forEach(c => c.userData.home && c.position.copy(c.userData.home)); grp.visible = L[k]; }
      }
      for (const k of ["mo", "ro", "unit"]) if (o.dims[k]) setVis(o.dims[k], sel && L[k]);
      o.marks.forEach((m, j) => m.material.linewidth = (sel ? 5 : selected ? 1.4 : sizeWidth <= 820 ? 2.5 : 3.4) + (j === 2 ? .6 : 0));
    }
    for (const m of ghostables) m.material = selected ? m.userData.ghost : m.userData.solid;
    $$(".vf-layers button, .vf-msec [data-l]").forEach(b => { b.classList.toggle("on", L[b.dataset.l]); b.disabled = !!selected && ((b.dataset.l === "mo" && !selected.mo) || (b.dataset.l === "ro" && !selected.ro)); });
    panel.querySelectorAll(".vf-row").forEach(r => r.classList.toggle("on", L[r.dataset.l] && !r.disabled));
  }
  function toggle(k) { if (selected && ((k === "mo" && !selected.mo) || (k === "ro" && !selected.ro))) return; L[k] = !L[k]; applyLayers(k); }
  $$(".vf-layers button, .vf-msec [data-l]").forEach(b => on(b, "click", () => toggle(b.dataset.l)));

  function size() { const r = stage.getBoundingClientRect(); return { w: Math.max(1, r.width), h: Math.max(1, r.height) }; }
  function updateView() {
    const { w, h } = size();
    if (walking && tab === "3d" && w <= 820) {
      const card = walkEl.querySelector(".vf-wcard"), bar = walkEl.querySelector(".vf-wbar");
      const tH = (card ? card.offsetHeight : 0) + 14, bH = (bar ? bar.offsetHeight : 0) + 14, F = h + tH + bH;
      camera.aspect = w / F; camera.setViewOffset(w, F, 0, bH, w, h); camera.updateProjectionMatrix();
      return { VH: F, fw: w - 16, fh: Math.max(80, h - tH - bH - 16) };
    }
    if (walking && tab === "3d") { const ph = $(".vf-walk").offsetHeight + 26; camera.aspect = w / (h + ph); camera.setViewOffset(w, h + ph, 0, 0, w, h); camera.updateProjectionMatrix(); return { VH: h + ph, fw: w - 24, fh: h - ph - 30 }; }
    if (!selected && tab === "3d" && w > 820) {
      const left = supOpen ? supEl.offsetWidth + 24 : !list.classList.contains("hide") ? list.offsetWidth + 24 : 0;
      camera.setViewOffset(w + left,h,0,0,w,h); camera.updateProjectionMatrix(); return {VH:h,fw:w-left,fh:h};
    }
    if (!selected || tab !== "3d") { camera.clearViewOffset(); camera.aspect = w / h; camera.updateProjectionMatrix(); return { VH: h, fw: w, fh: h }; }
    if (w > 820) { const pw = 384; camera.aspect = (w + pw) / h; camera.setViewOffset(w + pw, h, pw, 0, w, h); camera.updateProjectionMatrix(); return { VH: h, fw: w - pw - 24, fh: h - 110 }; }
    // phone: frame the opening between the Supplier bar (top, if shown) and the panel (bottom)
    const tb = supOpen && !supEl.hidden ? Math.min(70,supEl.offsetHeight) + 8 : 72;
    const ph = panel.offsetHeight + 10, F = h + ph - tb; camera.aspect = w / F; camera.setViewOffset(w, F, 0, ph - tb, w, h); camera.updateProjectionMatrix(); return { VH: F, fw: w - 16, fh: Math.max(80,h - ph - tb - 20) };
  }
  function flyTo(pos, target, dur = 850) { const p0 = camera.position.clone(), t0 = controls.target.clone(); tween("cam", dur, k => { const e = ease.io(k); camera.position.lerpVectors(p0, pos, e); controls.target.lerpVectors(t0, target, e); }); }

  function select(o) {
    if (!o || !o.g) return;
    leaveInside(); leaveElev();
    jump.hidden = true;
    if (walking) { const j = walkOrder.indexOf(o); if (j >= 0) walkGo(j); return; }
    if (tab !== "3d") setTab("3d");
    if (tweens.has("fold")) setUnboxed(unboxed, true);
    topView = false; viewButtons();
    selected = o; panel.scrollTop = 0; $(".vf-hint").style.opacity = 0;
    Object.assign(L, o.struct === "frame" ? { mo: false, ro: true, unit: false } : { mo: true, ro: false, unit: false });
    renderPanel(o); applyLayers(null);
    OPS.forEach(p => p.tagEl && p.tagEl.classList.toggle("sel", p === o));
    $$(".vf-item").forEach(i => i.classList.toggle("sel", i.dataset.id === o.id));
    if (size().w > 820) list.classList.add("hide"); else list.classList.remove("show");
    frameOpening(o);
    if (opts.onSelect) try { opts.onSelect(o.id); } catch (_) {}
  }
  function frameOpening(o) {
    scene.updateMatrixWorld();
    const v = updateView(), r = o.rects.mo || o.rects.ro, cyL = (r.y0 + r.y1) / 2;
    const c = o.g.localToWorld(new THREE.Vector3(.75, cyL + .55, 0));
    const halfH = (r.y1 - r.y0) / 2 + 2.4, halfW = (r.x1 - r.x0) / 2 + 2.6, t = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    let D = Math.max(halfH * v.VH / (t * v.fh), halfW * v.VH / (t * v.fw)) * 1.04;
    if (unboxed) { flyTo(c.clone().addScaledVector(flatDir, Math.max(D,6)), c, 700); return; }
    D = Math.min(Math.max(D, 6), maxDistFor(o));
    const X = new THREE.Vector3().crossVectors(UP, o.n);
    // try the usual three-quarter view first, then the other side, square on, and closer in,
    // and take the first spot with a clear line of sight to the whole opening
    const pts = [[0, 0], [-.35, -.35], [.35, -.35], [-.35, .35], [.35, .35]].map(([fx, fy]) => o.g.localToWorld(new THREE.Vector3((r.x0 + r.x1) / 2 + fx * (r.x1 - r.x0), cyL + fy * (r.y1 - r.y0), .3)));
    let best = null, bestN = -1;
    search: for (const k of [1, .8, .62, .45]) for (const side of [.18, -.18, 0, .4, -.4]) {
      const d = D * k, p = c.clone().add(o.n.clone().multiplyScalar(d)).add(X.clone().multiplyScalar(d * side)).add(new THREE.Vector3(0, d * .08, 0));
      const n = clearView(p, pts); if (n > bestN) { bestN = n; best = p; } if (n === pts.length) break search;
    }
    flyTo(best, c);
  }
  const sight = new THREE.Raycaster();
  function clearView(from, pts) {
    const blockers = roofGroup.visible ? [wallGroup, roofGroup] : [wallGroup]; let n = 0;
    for (const p of pts) {
      const d = p.clone().sub(from), L = d.length(); sight.set(from, d.normalize()); sight.far = L - .2;
      if (!sight.intersectObjects(blockers, true).some(h => h.object.isMesh && !ghostables.includes(h.object))) n++;
    }
    return n;
  }
  // keep the camera outside the next wall it would back into (ray along outward normal)
  const probe = new THREE.Raycaster();
  function maxDistFor(o) { if (unboxed) return 70; const c = o.g.localToWorld(new THREE.Vector3(0, (o.rects.mo || o.rects.ro).y0 + 3, .2)); probe.set(c, o.n); probe.far = 80; const h = probe.intersectObject(wallGroup, true)[0]; return h ? Math.max(6, h.distance - 1.5) : 70; }

  /* Unboxed is a set of elevation strips. All exteriors face up, with
     viewer-left preserved. Keep separate rows for the upper walls and
     measure extents including openings spanning the ends of short walls. */
  let unboxed = false, foldK = 0, flatWidth = 0, flatDepth = 0, topView = false;
  const Q0 = new THREE.Quaternion(), flatDir = new THREE.Vector3(0, 1, .001).normalize();
  const flatLabels = [], flatTilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1,0,0), -Math.PI / 2);
  const normalFog = scene.fog;
  const jump = $(".vf-jump");
  function layoutWalls() {
    jump.hidden = true;
    const { w } = size(), limit = w <= 820 ? 110 : 215;
    for (const label of flatLabels) { scene.remove(label); label.element.remove(); }
    flatLabels.length = 0;
    const rows = [];
    for (const side of ["Front","Right side","Rear","Left side","Upper"]) {
      const parts = elements.filter(el => (el.bottom > 1 ? "Upper" : faceName(el.outward)) === side);
      const along = el => el.P.dot(new THREE.Vector3().crossVectors(UP, el.outward)) + el.L / 2 * Math.sign(el.dir.dot(new THREE.Vector3().crossVectors(UP, el.outward)));
      parts.sort((a,b) => along(a) - along(b));
      let row, first = true;
      const span = parts.reduce((n,el) => n + el.L + 2, -2);
      const rowLimit = span > limit && span < limit * 2 ? span / 2 : limit;
      for (const el of parts) {
        const right = new THREE.Vector3().crossVectors(UP, el.outward);
        const forward = el.dir.dot(right) > 0;
        const lo = Math.min(0, ...el.holes.map(t => t.u0)), hi = Math.max(el.L, ...el.holes.map(t => t.u1));
        const width = hi - lo, height = el.maxTop - el.bottom;
        if (!row || row.width + width + 2 > limit || (first && row.width >= rowLimit)) {
          if (row) first = false;
          row = { side, width: 0, height: 0, parts: [] }; rows.push(row);
        }
        if (row.parts.length) row.width += 2;
        el.foldQ = flatTilt.clone().multiply(new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, UP, el.outward)).invert());
        row.parts.push({ el, x: row.width + (forward ? -lo : hi) });
        row.width += width; row.height = Math.max(row.height, height);
      }
    }
    flatWidth = Math.max(...rows.map(r => r.width));
    const gap = Math.max(8, 35 * flatWidth / Math.max(280, w - 30));
    flatDepth = rows.reduce((sum,r) => sum + r.height + gap, 0);
    let z = -flatDepth / 2;
    for (const row of rows) {
      const siblings = rows.filter(r => r.side === row.side);
      const d = document.createElement("button"); d.className = "vf-strip";
      d.textContent = row.side + (siblings.length > 1 ? " " + (siblings.indexOf(row)+1) : "") + " +";
      d.title = "Zoom to this row";
      d.onclick = () => {
        const {fw,fh,VH} = updateView(), target = new THREE.Vector3(0,1,lab.position.z + gap*.58 + row.height/2);
        const dist = Math.max(row.width / Math.max(1,fw-36), (row.height + gap) / Math.max(80,fh-160)) * VH / (2*Math.tan(THREE.MathUtils.degToRad(camera.fov/2)));
        const openings = row.parts.flatMap(({el}) => OPS.filter(o => o.el === el).sort((a,b) => {
          const right = new THREE.Vector3().crossVectors(UP,el.outward);
          return (a.u - b.u) * el.dir.dot(right);
        }));
        jump.innerHTML = `<strong>${row.side}</strong>` + openings.map(o => `<button data-jump="${esc(o.id)}">${esc(o.id)}</button>`).join("") + '<button data-vf="allwalls" aria-label="All walls">×</button>';
        jump.querySelectorAll("[data-jump]").forEach(b => b.onclick = () => select(openings.find(o => o.id === b.dataset.jump)));
        jump.hidden = false;
        flyTo(target.clone().addScaledVector(flatDir,dist),target,500);
      };
      const lab = new CSS2DObject(d); lab.position.set(0, 1, z + gap * .42); lab.visible = false;
      scene.add(lab); flatLabels.push(lab);
      z += gap + row.height;
      for (const {el,x} of row.parts) el.foldOff = new THREE.Vector3(x - row.width / 2, 1, z + el.bottom).sub(el.P);
    }
  }
  function setFold(k) {
    foldK = k;
    for (const el of elements) for (const pivot of [el.wallPivot, el.openPivot]) {
      if (!pivot) continue;
      pivot.quaternion.slerpQuaternions(Q0, el.foldQ, k);
      pivot.position.copy(el.P).addScaledVector(el.foldOff, k);
    }
  }
  function flatView() {
    const { h } = size(), v = updateView(), target = new THREE.Vector3(0,1,0);
    const dist = Math.max(flatWidth / Math.max(1,v.fw - 36), flatDepth / Math.max(80,h - 162)) * v.VH / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
    return { pos: target.clone().addScaledVector(flatDir, Math.max(12,dist * 1.02)), target };
  }
  function viewButtons() {
    const active = inside ? "inside" : elevAt >= 0 ? "elev" : unboxed ? "unbox" : topView ? "top" : "home";
    $$(".vf-views button, .vf-msec [data-view]").forEach(b => { b.classList.toggle("on",b.dataset.vf === active); b.setAttribute("aria-pressed",String(b.dataset.vf === active)); });
  }
  function setUnboxed(v, instant = false) {
    if (v === unboxed && !tweens.has("fold")) return;
    jump.hidden = true;
    const from = foldK, to = v ? 1 : 0;
    if (v) { layoutWalls(); $(".vf-hint").style.opacity = 0; }
    unboxed = v; topView = false; viewButtons();
    $(".vf").classList.toggle("unboxed", v);
    controls.enableRotate = !v; controls.maxDistance = v ? 1500 : 500;
    controls.mouseButtons.LEFT = v ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE;
    controls.touches.ONE = v ? THREE.TOUCH.PAN : THREE.TOUCH.ROTATE;
    scene.fog = v ? null : normalFog;
    const roof = $('[data-vf="roof"]'); roof.disabled = v;
    const extras = show => {
      slab.visible = show; roofGroup.visible = show; roof.classList.toggle("on",show);
      wallGroup.children.forEach(c => { if (c.userData.cheek) c.visible = show; });
      for (const m of ghostables) m.visible = show;
    };
    // Compute the destination camera against the finished transforms, even
    // when the user changes views mid-flight. Then animate from the live pose.
    tweens.delete("fold"); setFold(to); extras(!v); scene.updateMatrixWorld();
    if (instant) return;
    if (selected) frameOpening(selected);
    else { const u = v ? flatView() : { pos: homePos(), target: HOME_T }; flyTo(u.pos, u.target, 700); }
    extras(false); setFold(from);
    tween("fold", 660, k => setFold(from + (to-from) * ease.io(k)), () => extras(!v));
  }
  // step back along dir from T until every point is on screen
  function fitPos(T, dir, pts, D0) {
    const { fw:w, fh:h } = updateView(), cam = new THREE.PerspectiveCamera(camera.fov, w / h, 0.1, 3000), v = new THREE.Vector3();
    for (let D = D0; D < 900; D += 3) {
      cam.position.copy(T).addScaledVector(dir, D); cam.lookAt(T); cam.updateMatrixWorld(); cam.updateProjectionMatrix();
      if (pts.every(p => { v.copy(p).project(cam); return Math.abs(v.x) <= 0.94 && Math.abs(v.y) <= 0.9 * Math.max(80,h - 120) / h; })) return cam.position.clone();
    }
    return T.clone().addScaledVector(dir, 900);
  }
  function overview() {
    jump.hidden = true;
    if (tweens.has("fold")) setUnboxed(unboxed,true);
    selected = null; Object.assign(L, { mo: true, ro: true, unit: true });
    if (size().w > 820 && !supOpen) list.classList.remove("hide");
    updateView(); applyLayers(null); panel.classList.remove("show");
    OPS.forEach(p => p.tagEl && p.tagEl.classList.remove("sel")); $$(".vf-item").forEach(i => i.classList.remove("sel"));
    topView = false; viewButtons(); if (unboxed) { const u = flatView(); flyTo(u.pos, u.target); } else flyTo(homePos(), HOME_T.clone());
  }
  function homePos() {
    return fitPos(HOME_T, HOME_DIR, HOME_PTS, 65);
  }
  const srcLabel = { mfr: "mfr R/O on order", calc: "calc · inside bucks", rule: "rule · unit + ½\"", order: "on order", quote: "on order", plan: "plan size" };
  function sizeRow(k, label, sz, src, off) {
    const dis = !sz;
    return `<button class="vf-row" data-l="${k}" ${dis ? "disabled" : ""}><i></i><span class="l">${label}</span><span class="v">${dis ? "—" : frac(sz[0]) + " × " + frac(sz[1])}</span><span class="f"><span>${dis ? off : ftin(sz[0]) + " × " + ftin(sz[1])}</span><span>${dis ? "" : src}</span></span></button>`;
  }
  function flagsHTML(o) {
    if (!o.flags.length) return `<div class="vf-flags"><div class="vf-flag ok">✓ Plan and order match</div></div>`;
    return `<div class="vf-flags">${o.flags.map(f => `<div class="vf-flag ${confirmed(o,f) ? "confirmed" : f.sev}"><b>${confirmed(o,f) ? "CONFIRMED AS ORDERED" : f.sev === "error" ? "PLAN ≠ ORDER" : f.sev === "warn" ? "CHECK" : "NOTE"}</b>${esc(f.msg)}</div>`).join("")}</div>`;
  }
  function renderPanel(o) {
    const block = o.struct === "block", ord = o.order, plan = o.plan || {};
    const saved = walkState.results[o.id] || {};
    const ix = walkOrder.indexOf(o);
    const mode = modeFor(o, saved.mode || "mo"), target = sizeOf(o,mode), tLabel = LBL[mode] + (mode === "unit" ? " size" : " opening");
    panel.innerHTML = `
    <div class="vf-ph"><span class="vf-tag ${o.status}">${esc(o.id)}</span><div><div class="t">${esc(o.room || o.name)}</div><div class="s">${faceName(o.n)} · ${block ? "Block" : "Wood frame"}</div></div>
      <div class="vf-step"><button data-vf-step="-1" aria-label="Previous opening">‹</button><button data-vf-step="1" aria-label="Next opening">›</button></div><button class="x" aria-label="Close">×</button></div>
    <div class="vf-struct ${o.struct}">${esc(o.name)}<span>${block ? "Measure masonry before bucking" : "Measure between the lumber · no masonry buck"}</span></div>
    ${walkState.results[o.id]?.status === "bad" ? walkPanelHTML(o) : ""}
    <div class="vf-rows">
      ${sizeRow("mo", "Masonry", o.mo, srcLabel[o.moSrc] || "", "N/A, stick framed")}
      ${sizeRow("ro", "Rough", o.ro, srcLabel[o.roSrc] || "", "by others")}
      ${sizeRow("unit", "Unit", o.unit, ord ? esc(ord.unitLabel || "unit") : "plan size", "")}
    </div>
    ${flagsHTML(o)}
    <div class="vf-cmp">
      <div><b>Order</b>${ord ? `${esc(ord.vendor)} · #${esc(ord.quote)} · line ${esc(ord.line)}<br><span>${esc(ord.product)}${ord.tag ? " · tag “" + esc(ord.tag) + "”" : ""}</span>` : "<span>Not on these orders</span>"}</div>
      <div><b>Plan</b>${plan.callout ? esc(plan.callout) : "<span>— not tagged —</span>"} <span>· sheet ${esc(plan.sheet || "—")}</span></div>
    </div>
    <div class="vf-meta">
      ${ord && ord.notes ? `<div><b>Notes</b>${esc(ord.notes)}${ord.egress === true ? " · <i>egress</i>" : ""}${ord.tempered ? " · tempered" : ""}</div>` : ""}
      <div><b>${o.kind === "window" ? (block ? "Sill (MO)" : "Sill (RO)") : "Bottom"}</b>${ftin(((block ? o.rects.mo : o.rects.ro).y0 - (o.base ?? 0)) * 12)} above ${o.base ? "garage " : ""}floor${o.kind === "window" && block ? " · head " + ftin(o.headInches ?? R.windowHeadMO) + " AFF" : ""}</div>
    </div>
    ${walkState.results[o.id]?.status === "bad" ? "" : walkPanelHTML(o)}
    <div class="vf-field"><div class="h">Field check · ${tLabel}</div>
      <div class="in"><input class="fw" aria-label="Measured width in inches" inputmode="decimal" placeholder="W e.g. ${frac(target[0]).replace('"', "")}" value="${esc(saved.w || "")}"><span>×</span><input class="fh" aria-label="Measured height in inches" inputmode="decimal" placeholder="H" value="${esc(saved.h || "")}"></div>
      <div class="res"></div></div>`;
    panel.classList.add("show");
    panel.querySelector(".x").onclick = overview;
    panel.querySelectorAll("[data-vf-step]").forEach(b => b.onclick = () => select(walkOrder[(ix + Number(b.dataset.vfStep) + walkOrder.length) % walkOrder.length]));
    panel.querySelectorAll(".vf-row").forEach(r => r.onclick = () => toggle(r.dataset.l));
    const fw = panel.querySelector(".fw"), fh = panel.querySelector(".fh"), fr = panel.querySelector(".res");
    const upd = () => {
      const prev = walkState.results[o.id] || {};
      if ((prev.w || "") !== fw.value || (prev.h || "") !== fh.value) {
        if (!fw.value && !fh.value && !prev.status) delete walkState.results[o.id];
        else walkState.results[o.id] = { ...prev, mode, w: fw.value, h: fh.value, ts: Date.now() };
        persist(o.id, 900); renderSup();
      }
      const out = []; [[fw.value, target[0], "W"], [fh.value, target[1], "H"]].forEach(([v, t, a]) => { const m = parseIn(v); if (m == null) return; const d = m - t, ad = Math.abs(d); const cls = ad <= R.fieldOk ? "ok" : ad <= R.fieldCheck ? "warn" : "error"; out.push(`<span class="${cls}">${a} ${d === 0 ? "exact" : (d > 0 ? "+" : "−") + frac(ad)} ${cls === "ok" ? "✓" : cls === "warn" ? "check" : "✗"}</span>`); });
      fr.innerHTML = out.join(" &nbsp; "); renderOrder();
    };
    fw.oninput = fh.oninput = upd; upd();
    wirePanelWalk(o);
  }
  function walkPanelHTML(o) {
    const r = walkState.results[o.id]?.status ? walkState.results[o.id] : null;
    return `<div class="vf-wpanel ${r ? r.status : ""}">
      <div class="h">Site verification${r ? ` · <b>${r.status === "ok" ? (bigOf(o, r) ? "✓ Right, but bigger" : "✓ Verified") : "✗ Not right"}</b> <span>${new Date(r.ts).toLocaleDateString()} · ${LBL[r.mode] || ""}</span>` : " · not checked yet"}</div>
      ${r && bigOf(o, r) ? `<div class="vf-bigout">${canBuck(o,r.mode) ? "Add bucking · " : ""}${bigText(o, bigOf(o, r))}</div>${r.note ? `<div class="vf-mute">${esc(r.note)}</div>` : ""}` : ""}
      ${r && r.status === "bad" ? `<div class="vf-reasons sm">${REASONS.map(([k, l]) => `<button data-preason="${k}" class="${reasonsOf(r).includes(k) ? "on" : ""}">${l}</button>`).join("")}</div><textarea class="wnote" rows="2" placeholder="Note">${esc(r.note || "")}</textarea>${r.w || r.h ? `<div class="vf-mute">Measured: ${esc(r.w || "—")} × ${esc(r.h || "—")}</div>` : ""}` : ""}
      <div class="vf-wpbtns"><button data-wp="ok" class="ok">✓ Right</button><button data-wp="bad" class="bad">✗ Not right</button>${r ? `<button data-wp="clear">Clear</button>` : ""}</div>
    </div>`;
  }
  function wirePanelWalk(o) {
    panel.querySelectorAll("[data-wp]").forEach(b => b.onclick = () => {
      const a = b.dataset.wp, prev = walkState.results[o.id] || {};
      if (a === "clear") { if (prev.w || prev.h) walkState.results[o.id] = { w: prev.w, h: prev.h, ts: Date.now() }; else delete walkState.results[o.id]; }
      else walkState.results[o.id] = { ...prev, status: a, mode: modeFor(o,prev.mode || "mo"), ts: Date.now(), note: a === "ok" ? "" : (prev.note || ""), tags: a === "ok" ? [] : reasonsOf(prev), ...(a === "ok" && (prev.tags || []).includes("oversize") ? { w: "", h: "" } : {}) };
      persist(o.id); decorate(); renderPanel(o); applyLayers(null);
      if (a === "bad") { const t = panel.querySelector(".wnote"); if (t) t.focus(); }
    });
    const t = panel.querySelector(".wnote");
    if (t) t.oninput = () => { walkState.results[o.id].note = t.value; persist(o.id, 700); renderSup(); };
    panel.querySelectorAll("[data-preason]").forEach(b => b.onclick = () => {
      const r = walkState.results[o.id], k = b.dataset.preason, tags = new Set(reasonsOf(r));
      if (tags.has(k)) tags.delete(k); else tags.add(k); r.tags = [...tags]; b.classList.toggle("on", tags.has(k)); persist(o.id); decorate();
    });
  }

  /* ---------------- list ---------------- */
  function renderList() {
    const grp = [["Doors", o => o.kind === "door"], ["Windows", o => o.kind === "window"]];
    const search = list.querySelector("input")?.value || "", y = list.scrollTop;
    list.innerHTML = `<div class="vf-list-head"><strong>Openings <small>${OPS.length}</small></strong><button data-vf="list" aria-label="Close openings">×</button>
      <input type="search" placeholder="Find by tag or room" aria-label="Find by tag or room" value="${esc(search)}">
      <div class="vf-tally"></div></div>` + grp.filter(([, f]) => OPS.some(f)).map(([h, f]) => `<h4>${h}</h4>` + OPS.filter(f).map(o => {
      const sz = o.struct === "block" ? "MO " + pair(o.mo) : "RO " + pair(o.ro);
      return `<button class="vf-item" data-id="${esc(o.id)}"><i style="background:var(--vf-${o.struct})"></i><b>${esc(o.id)}</b><span>${esc(o.name)}</span>${o.flagCount ? `<u class="${o.status}">!</u>` : ""}<em>${sz}</em></button>`;
    }).join("")).join("");
    const q = list.querySelector("input");
    q.oninput = () => {
      const term = q.value.toLowerCase().trim();
      list.querySelectorAll(".vf-item").forEach(b => b.hidden = !b.dataset.search.includes(term));
      list.querySelectorAll("h4").forEach(h => {
        let next = h.nextElementSibling;
        while (next?.hidden && next.matches(".vf-item")) next = next.nextElementSibling;
        h.hidden = !next?.matches(".vf-item");
      });
    };
    list.querySelectorAll(".vf-item").forEach(b => {
      const o = OPS.find(o => o.id === b.dataset.id);
      b.dataset.search = [o.id,o.room,o.name,o.order?.vendor].join(" ").toLowerCase();
      b.onclick = () => select(o);
    });
    q.oninput(); list.scrollTop = y; tally();
  }
  function tally() {
    const c = counts();
    $(".vf-progress").innerHTML = `<b>${OPS.length} openings</b><span>${c.ok} verified</span><span>${c.bad} to fix</span>${c.left ? `<span>${c.left} left</span>` : ""}`;
    list.querySelector(".vf-tally").innerHTML = `<span>${c.ok} verified</span><span>${c.bad} to fix</span><span>${c.left} left</span>`;
    list.querySelectorAll(".vf-item").forEach(b => { b.dataset.walk = walkState.results[b.dataset.id]?.status || ""; });
  }

  /* ---------------- order sheet ---------------- */
  let orderFilter = "all";
  function fieldStatus(o) {
    const wr = walkState.results[o.id];
    if (wr?.status) { const b = bigOf(o, wr); return wr.status === "ok" ? `<span class="vf-chip ${b ? "big" : "ok"}" title="${b ? esc((canBuck(o,wr.mode) ? "Add bucking · " : "") + bigText(o, b)) : ""}">site ✓${b ? " bigger" : ""}</span>` : `<span class="vf-chip error" title="${esc(wr.note || "")}">site ✗${reasonsOf(wr).length ? " " + esc(REASON_LABEL[reasonsOf(wr)[0]].toLowerCase()) : ""}</span>`; }
    const saved = wr || {};
    const target = o.struct === "block" ? o.mo : o.ro; const ds = [[saved.w, target[0]], [saved.h, target[1]]].map(([v, t]) => { const m = parseIn(v); return m == null ? null : Math.abs(m - t); }).filter(d => d != null);
    if (!ds.length) return ""; const worst = Math.max(...ds);
    return worst <= R.fieldOk ? `<span class="vf-chip ok">field ✓</span>` : worst <= R.fieldCheck ? `<span class="vf-chip warn">field check</span>` : `<span class="vf-chip error">field ✗</span>`;
  }
  function renderPlanSchedule() {
    const ws=OPS.filter(o=>o.kind==="window").length;
    orderEl.innerHTML=`<div class="vf-osum">
      <div class="vf-stat"><b>${ws}</b><span>window openings</span></div>
      <div class="vf-stat"><b>${OPS.length-ws}</b><span>door openings</span></div>
      <div class="vf-sp"></div><button class="vf-btn" data-vf="csv">Export CSV</button></div>
      <div class="vf-og"><div class="vf-oh"><b>Preliminary schedule</b><span>Plan dimensions in inches · No supplier order attached</span></div>
      <p class="vf-mute vf-onote">Each row is one installation. Select a header mark to check its location in 3D. Confirm sizes, operation, transoms and clearances before ordering.</p>
      <div class="vf-prelim"><div class="vf-plan-cols"><b>Mark</b><b>Room and callout</b><b>Nominal size</b><b>Head above floor</b><b>Review</b></div>
      ${OPS.map(o=>`<button class="vf-tr vf-plan-cols" data-oid="${esc(o.id)}">
      <b>${esc(o.id)}</b><span>${esc(o.room)}<small>${esc(o.plan.callout)}</small></span>
      <span>${pair(o.unit)}</span><span>${o.headInches ? ftin(o.headInches) : "—"}</span>
      <small>${esc(o.plan.assumed || (o.kind==="window"?"Confirm operation":"Confirm with supplier"))}${fieldStatus(o)}</small></button>`).join("")}</div></div>`;
    orderEl.querySelectorAll("[data-oid]").forEach(b=>b.onclick=()=>select(OPS.find(o=>o.id===b.dataset.oid)));
    orderEl.querySelector("[data-vf=csv]").onclick=exportCSV;
  }
  function renderOrder() {
    if(job.job.planOnly && !job.orders.length) return renderPlanSchedule();
    const groups = job.orders.map(ord => ({ ord, items: OPS.filter(o => o.order && o.order.vendor === ord.vendor) }));
    const none = OPS.filter(o => !o.order); if (none.length) groups.push({ ord: null, items: none });
    const errs = OPS.filter(o => o.status === "error").length, warns = OPS.filter(o => o.status === "warn").length;
    const pass = (o) => orderFilter === "all" || (orderFilter === "flags" ? o.flagCount > 0 : true);
    const chips = (o) => o.flags.filter(f => f.sev !== "info").map(f => `<span class="vf-chip ${confirmed(o,f) ? "confirmed" : f.sev}" title="${esc(f.msg)}">${confirmed(o,f) ? "✓ confirmed " : ""}${esc(f.code.replace("_", " ").toLowerCase())}</span>`).join("") || `<span class="vf-chip ok">match</span>`;
    orderEl.innerHTML = `
      <div class="vf-osum">
        <div class="vf-stat"><b>${OPS.length}</b><span>openings</span></div>
        <div class="vf-stat"><b>${job.orders.length}</b><span>orders</span></div>
        <div class="vf-stat err"><b>${errs}</b><span>plan ≠ order</span></div>
        <div class="vf-stat warn"><b>${warns}</b><span>to check</span></div>
        <div class="vf-sp"></div>
        <div class="vf-seg"><button data-of="all" class="${orderFilter === "all" ? "on" : ""}">All</button><button data-of="flags" class="${orderFilter === "flags" ? "on" : ""}">Flagged only</button></div>
        <button class="vf-btn" data-vf="csv">Export CSV</button>
      </div>
      ${groups.map(({ ord, items }) => {
        const rows = items.filter(pass); if (!rows.length) return "";
        return `<div class="vf-og"><div class="vf-oh">${ord ? `<b>${esc(ord.vendor)}</b><span>Quote #${esc(ord.quote)} · ${esc(ord.dealer)} · ${esc(ord.date)}${ord.leadTime ? " · lead " + esc(ord.leadTime) : ""}</span>` : `<b>${job.job.planOnly ? "Preliminary schedule · plan only" : "Not on these orders"}</b><span>On the plan but not on any order sheet.</span>`}</div>
        <div class="vf-otable"><div class="vf-tr th"><span>Line</span><span>Tag</span><span>Location / product</span><span>Unit</span><span>R.O.</span><span>M.O.</span><span>Plan callout</span><span>Status</span></div>
        ${rows.map(o => `<div class="vf-tr ${o.status}" data-oid="${esc(o.id)}" role="button" tabindex="0">
          <span class="mono">${esc(o.order ? o.order.line : "—")}</span>
          <span><b class="vf-tag sm ${o.status}">${esc(o.id)}</b></span>
          <span><b>${esc(o.room)}</b><small>${esc(o.order ? o.order.product : o.name)} · <i class="${o.struct}">${o.struct === "block" ? "CMU" : "frame"}</i></small></span>
          <span class="mono" data-k="Unit">${pair(o.unit)}</span>
          <span class="mono" data-k="R.O.">${pair(o.ro)}</span>
          <span class="mono" data-k="M.O.">${o.mo ? pair(o.mo) : "N/A"}</span>
          <span data-k="Plan">${esc(o.plan && o.plan.callout || "— untagged —")}</span>
          <span class="chips">${chips(o)}${fieldStatus(o)}</span>
        </div>${walkState.results[o.id]?.status === "bad" && walkState.results[o.id].note ? `<div class="vf-tr-msg bad">✗ ${esc(walkState.results[o.id].note)}</div>` : ""}${o.flagCount && orderFilter === "flags" ? `<div class="vf-tr-msg">${remaining(o).filter(f => f.sev !== "info").map(f => "• " + esc(f.msg)).join("<br>")}</div>` : ""}`).join("")}
        </div></div>`;
      }).join("")}
      <p class="vf-mute vf-onote">Tap a row to jump to that opening in 3D. M.O. comes from the order where the vendor wrote it; otherwise it's calculated by the Anchor rule (see Rules).</p>`;
    orderEl.querySelectorAll("[data-of]").forEach(b => b.onclick = () => { orderFilter = b.dataset.of; renderOrder(); });
    orderEl.querySelectorAll(".vf-tr[data-oid]").forEach(r => { const go = () => select(OPS.find(o => o.id === r.dataset.oid)); r.onclick = go; r.onkeydown = e => { if (e.key === "Enter") go(); }; });
    const csv = orderEl.querySelector('[data-vf="csv"]'); if (csv) csv.onclick = exportCSV;
  }
  function exportCSV() {
    const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = [["Tag", "Room", "Structure", "Vendor", "Quote", "Line", "Product", "Unit W", "Unit H", "RO W", "RO H", "MO W", "MO H", "Plan callout", "Status", "Flags"]];
    for (const o of OPS) rows.push([o.id, o.room, o.struct, o.order?.vendor, o.order?.quote, o.order?.line, o.order?.product || o.name, o.unit?.[0], o.unit?.[1], o.ro?.[0], o.ro?.[1], o.mo?.[0], o.mo?.[1], o.plan?.callout, o.status, o.flags.map(f => (confirmed(o,f) ? "Confirmed as ordered · " : "") + f.msg).join(" | ")]);
    if(job.job.planOnly && !job.orders.length) {
      rows.length=0;
      rows.push(["Header","Room","Type","Plan callout","Nominal width (in)","Nominal height (in)","Header AFF (in)","Status","Review"]);
      for(const o of OPS) rows.push([o.id,o.room,o.kind,o.plan.callout,...o.unit,o.headInches,"Plan only",o.plan.assumed||"Confirm with supplier"]);
    }
    const blob = new Blob([rows.map(r => r.map(q).join(",")).join("\n")], { type: "text/csv" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = job.job.slug + "-openings.csv"; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  const workEl = $(".vf-workshop");
  let workshop = null, workRequest = 0, returnTab = "3d", saving=false;
  async function saveJob(back=false) {
    if (!opts.library || saving) return;
    saving=true;
    const btn=$(".vf-save-job");
    try {
      btn.textContent="Saving…";
      if (workshop || !opts.library.cloud || opts.library.localOnly) await opts.library.save(workshop?.snapshot() ?? opts.library.draft);
      if (workEl?.querySelector("[data-draft-status]")) workEl.querySelector("[data-draft-status]").textContent=opts.library.cloud?"Saved to account":"Saved on device";
      if (back) return opts.library.back();
      btn.textContent="Saved ✓";
      setTimeout(()=>{ if(!disposed && !saving) btn.textContent="Save job"; },1800);
    } catch (e) {
      btn.textContent="Save job";
      alert("Job not saved. "+e.message);
    } finally { saving=false; }
  }
  async function openWorkshop() {
    if (!workEl || !opts.workshop || tab === "workshop") return;
    const request = ++workRequest;
    returnTab = tab;
    try {
      const { createWorkshop } = await import("./workshop.js");
      if (disposed || request !== workRequest || document.hidden) return;
      if (opts.library?.offline) throw new Error("Reconnect and reopen this job to load your account draft. The model and site walk are still available.");
      if (!workshop) workshop = createWorkshop(workEl,job,opts.workshop,()=>setTab(returnTab),opts.library);
      workshop.show();
      tab = "workshop";
      $(".vf").classList.add("vf-private");
      workEl.hidden = false;
      workEl.querySelector("[data-show]")?.focus({preventScroll:true});
    } catch (err) {
      workEl.replaceChildren();
      alert("Workshop could not open. "+err.message);
    }
  }
  on(document,"visibilitychange",()=>{
    if (document.hidden) {
      workRequest++;
      if (tab === "workshop") setTab(returnTab);
    }
  });
  function setTab(t) {
    workRequest++;
    if (tab === "workshop") {
      workEl.hidden = true;
      workshop.hide();
      $(".vf").classList.remove("vf-private");
      $(".vf-work-btn").focus({preventScroll:true});
    }
    tab = t; $$("[data-vf-tab]").forEach(b => { b.classList.toggle("on", b.dataset.vfTab === t); b.setAttribute("aria-selected",String(b.dataset.vfTab === t)); });
    $(".vf").classList.toggle("show-order",t === "order");
    stage.hidden = t !== "3d"; orderEl.hidden = t !== "order"; $("[data-vf-3dtools]").style.visibility = t === "3d" ? "visible" : "hidden";
    if (t === "order") renderOrder(); else { resize(); if (selected && walking) frameOpening(selected); }
  }
  $$("[data-vf-tab]").forEach(b => on(b, "click", () => setTab(b.dataset.vfTab)));

  /* ---------------- toolbar ---------------- */
  const toolsEl = $("[data-vf-3dtools]"), moreBtn = $('[data-vf="more"]');
  const setMore = (open) => { toolsEl.classList.toggle("more-open", open); moreBtn.setAttribute("aria-expanded", String(open)); };
  on(root, "click", async e => {
    const b = e.target.closest("[data-vf]");
    // any other tap closes the menu, except the Sizes chips, which toggle in place
    if (toolsEl.classList.contains("more-open") && (!b || b.dataset.vf !== "more") && !e.target.closest(".vf-msec [data-l]")) setMore(false);
    if (!b) return; const a = b.dataset.vf;
    if(a==="inside"){leaveElev();showInside();return;}
    if(a==="elev"){showElev(elevAt<0?0:elevAt);return;}
    if(a==="plan"){setPlanOn(!planOn);return;}
    if(a==="shadows"){
      if(topView||inside) shadowOverride=!sun.castShadow;
      else { shadowPref=!shadowPref; try{localStorage.setItem(SHADOW_KEY,shadowPref?"on":"off");}catch(_){} }
      invalidate();return;
    }
    if(a==="addplan"){$("[data-plan-file]").click();return;}
    if(inside && ["home","top","unbox","roof","list","walk","supplier","gohome"].includes(a))leaveInside();
    if(elevAt>=0 && ["home","top","unbox","list","walk","supplier","gohome"].includes(a))leaveElev();
    if(bp && ["home","unbox","inside","elev","list","walk","supplier","gohome","roof"].includes(a))leaveBlueprint();
    if (a === "more") { setMore(!toolsEl.classList.contains("more-open")); return; }
    if (a === "jobs") saveJob(true);
    else if (a === "save-job") saveJob();
    else if (a === "workshop") openWorkshop();
    else if (a === "close") { if (opts.onClose) opts.onClose(); }
    else if (a === "list") {
      const wide = size().w > 820, opening = wide ? list.classList.contains("hide") : !list.classList.contains("show");
      if (opening && supOpen) toggleSup(false, true);
      if (opening) jump.hidden = true;
      list.classList.toggle("hide", wide && !opening); list.classList.toggle("show", !wide && opening);
      updateView(); if (wide && !selected && unboxed) { const u = flatView(); flyTo(u.pos,u.target,350); }
    }
    else if (a === "gohome") goHome();
    else if (a === "sun") {
      if (opts.library && workshop) {
        try { await opts.library.save(workshop.snapshot()); }
        catch(e){ alert(e.message); return; }
      }
      if (opts.onSunMode) opts.onSunMode(themeName !== "paper", { unboxed, supOpen, supExpanded, queue, select: selected && !walking ? selected.id : null, walk: walking ? walkState.i : null, tab }); }
    else if (a === "home") {
      if (unboxed) setUnboxed(false);
      else { roofGroup.visible = true; $('[data-vf="roof"]').classList.add("on"); overview(); }
    }
    else if (a === "unbox" || a === "allwalls") { if (unboxed) overview(); else setUnboxed(true); }
    else if (a === "top") enterBlueprint();
    else if (a === "roof") { roofGroup.visible = !roofGroup.visible; b.classList.toggle("on", roofGroup.visible); }
    else if (a === "tags") { showTags = !showTags; b.classList.toggle("on", showTags); }
    else if (a === "rules" || a === "roofChecks") {
      report.hidden = a !== "roofChecks";
      $("[data-opening-rules]").hidden = !report.hidden;
      $(".vf-modal").hidden = false;
      $(".vf-modal .vf-card").scrollTop = 0;
    }
    else if (a === "walk") openWalkSheet(false);
    else if (a === "share") openShareSheet();
    else if (a === "supplier") toggleSup();
    else if (a === "closeRules") $(".vf-modal").hidden = true;
    else if (a === "key") { const lg = $(".vf-legend"), op = !lg.classList.contains("open"); lg.classList.toggle("open", op); b.setAttribute("aria-expanded", String(op)); }
  });
  on($(".vf-modal"), "click", e => { if (e.target.classList.contains("vf-modal")) e.target.hidden = true; });
  // phone: the key opens from More and closes with a tap on it
  on($(".vf-legend .vf-key"), "click", () => { if (size().w <= 820) $(".vf-legend").classList.remove("open"); });

  /* ---------------- WALK THE SITE ---------------- */
  const walkEl = $(".vf-walk"), sheetEl = $(".vf-sheet");
  function counts() { let ok = 0, bad = 0; for (const o of walkOrder) { const r = walkState.results[o.id]; if (r?.status === "ok") ok++; else if (r?.status === "bad") bad++; } return { ok, bad, left: walkOrder.length - ok - bad }; }
  // ✗ openings grouped by the first reason picked (in REASONS order), "Other" last
  function badGroups() {
    const g = new Map();
    for (const o of walkOrder) {
      const r = walkState.results[o.id]; if (r?.status !== "bad") continue;
      const k = reasonsOf(r)[0] || "other";
      if (!g.has(k)) g.set(k, []); g.get(k).push(o);
    }
    return [...REASONS.map(x => x[0]), "other"].filter(k => g.has(k)).map(k => [k, k === "other" ? "Other" : REASON_LABEL[k], g.get(k)]);
  }
  function issuesHTML() {
    const groups = badGroups(), big = walkOrder.filter(o => bigOf(o, walkState.results[o.id]));
    if (!groups.length && !big.length) return "";
    const item = (o, cls, sub) => `<button data-issue="${esc(o.id)}"><b class="vf-tag sm ${cls}">${esc(o.id)}</b><span><b>${esc(o.name)}</b><small>${sub}</small></span><i>›</i></button>`;
    return `<div class="vf-issues">
      ${groups.map(([, label, list]) => `<div class="h">✗ ${esc(label)} (${list.length})</div>${list.map(o => { const r = walkState.results[o.id], more = reasonsOf(r).slice(1).map(t => REASON_LABEL[t]); return item(o, "error", `${esc([...more, r.note].filter(Boolean).join(" · ") || o.room || "")}${r.w || r.h ? ` · measured ${esc(r.w || "—")} × ${esc(r.h || "—")}` : ""}`); }).join("")}`).join("")}
      ${big.length ? `<div class="h big">✓ Oversize openings (${big.length})</div>${big.map(o => item(o, "ok", esc((canBuck(o, walkState.results[o.id].mode) ? "Add bucking · " : "") + bigText(o, bigOf(o, walkState.results[o.id]))))).join("")}` : ""}
    </div>`;
  }
  function openWalkSheet(complete) {
    if (!walkOrder.length) return;
    const c = counts(), started = c.ok + c.bad > 0, resumeAt = Math.min(walkState.i, walkOrder.length - 1);
    sheetEl.innerHTML = `<div class="vf-scard">
      <div class="vf-shead"><h3>${complete ? (c.left ? "Walk summary" : "Walk complete") : "Walk the site"}</h3><button class="x" data-ws="close" aria-label="Close">×</button></div>
      ${complete ? "" : `<p class="vf-mute">Walk clockwise from <b>${esc(walkOrder[0].id)}</b>. Check the size shown, flag a fix or skip ahead.</p>
      <div class="vf-h">Verify against</div>
      <div class="vf-wmode">${["mo", "ro", "unit"].map(k => `<button data-wm="${k}" class="${walkState.mode === k ? "on" : ""} ${k}"><i></i><b>${LBL[k]}</b><small>${k === "mo" ? "block opening" : k === "ro" ? "between the lumber" : "window / door size"}</small></button>`).join("")}</div>`}
      <div class="vf-wstats"><div class="ok"><b>${c.ok}</b><span>✓ right</span></div><div class="bad"><b>${c.bad}</b><span>✗ not right</span></div><div><b>${c.left}</b><span>not checked</span></div></div>
      ${issuesHTML()}
      <div class="vf-sbtns">
        ${!complete && selected && walkOrder.includes(selected) ? `<button data-ws="here" class="ghost2">Start at ${esc(selected.id)}</button>` : ""}
        ${started && store.canClear !== false ? `<button data-ws="clear" class="ghost">Clear results</button>` : ""}
        ${complete ? `${c.left ? `<button data-ws="resume" class="ghost2">Resume at ${esc(walkOrder[resumeAt].id)}</button>` : ""}<button data-ws="done" class="go">Done</button>` : `${started && resumeAt > 0 ? `<button data-ws="resume" class="ghost2">Resume at ${esc(walkOrder[resumeAt].id)}</button>` : ""}<button data-ws="start" class="go">Start walk ›</button>`}
      </div></div>`;
    sheetEl.hidden = false;
  }
  on(sheetEl, "click", e => {
    if (e.target === sheetEl) { sheetEl.hidden = true; return; }
    const m = e.target.closest("[data-wm]"); if (m) { walkState.mode = m.dataset.wm; saveWalk(); sheetEl.querySelectorAll("[data-wm]").forEach(b => b.classList.toggle("on", b === m)); return; }
    const is = e.target.closest("[data-issue]"); if (is) { sheetEl.hidden = true; select(OPS.find(o => o.id === is.dataset.issue)); return; }
    const b = e.target.closest("[data-ws]"); if (!b) return; const a = b.dataset.ws;
    if (a === "close" || a === "done") sheetEl.hidden = true;
    else if (a === "clear") { if (confirm("Clear all ✓ / ✗ results and notes for this job?")) { for (const k of Object.keys(walkState.results)) delete walkState.results[k]; walkState.i = 0; saveWalk(); try { store.clearAll(); } catch (e) { console.warn(e); } decorate(); openWalkSheet(false); } }
    else if (a === "here") startWalk(walkOrder.indexOf(selected));
    else if (a === "start") startWalk(0);
    else if (a === "resume") startWalk(walkState.i);
  });
  /* ---------------- SHARE (owner only) ---------------- */
  async function openShareSheet(action) {
    sheetEl.innerHTML = `<div class="vf-scard"><div class="vf-shead"><h3>Share</h3><button class="x" data-sh="close" aria-label="Close">×</button></div><p class="vf-mute">Working…</p></div>`;
    sheetEl.hidden = false;
    let url = null, err = "";
    try { url = action ? await opts.share[action]() : await opts.share.get(); } catch (e) { err = "Couldn't update the link. Check your connection and try again."; }
    sheetEl.innerHTML = `<div class="vf-scard">
      <div class="vf-shead"><h3>Share</h3><button class="x" data-sh="close" aria-label="Close">×</button></div>
      ${err ? `<p class="vf-flag error">${esc(err)}</p>` : ""}
      ${url ? `<p class="vf-mute">Anyone with this link can open the 3D model and the order sheet and walk the site, with no Anchor account. Their ✓ / ✗ and notes save to this job. Vendor dollar totals are hidden.</p>
        <div class="vf-h" style="margin-top:12px">Crew link</div>
        <div class="vf-sharebox"><input readonly value="${esc(url)}" data-sh-url><button class="vf-btn gold" data-sh="copy">Copy</button></div>
        <div class="vf-h" style="margin-top:12px">Supplier link</div>
        <p class="vf-mute">Opens Supplier review. Anyone with this link can confirm order differences, reopen decisions and edit site checks.</p>
        <div class="vf-sharebox"><input readonly value="${esc(url + "/supplier")}" data-sh-url><button class="vf-btn gold" data-sh="copy">Copy</button></div>
        <div class="vf-sbtns" style="margin-top:12px"><button data-sh="disable" class="ghost">Turn off link</button><button data-sh="regenerate" class="ghost2">New link</button></div>
        <p class="vf-mute" style="margin-top:8px">New link stops the old one from working.</p>`
      : `<p class="vf-mute">Sharing is off. Turn it on to get a link anyone can open, with no Anchor account. Vendor dollar totals stay hidden.</p>
        <div class="vf-sbtns" style="margin-top:12px"><button data-sh="enable" class="go">Turn on link</button></div>`}
    </div>`;
  }
  on(sheetEl, "click", async e => {
    const b = e.target.closest("[data-sh]"); if (!b) return; const a = b.dataset.sh;
    if (a === "close") { sheetEl.hidden = true; return; }
    if (a === "copy") {
      const i = b.parentElement.querySelector("[data-sh-url]");
      try { await navigator.clipboard.writeText(i.value); } catch (_) { i.select(); try { document.execCommand("copy"); } catch (_) {} }
      b.textContent = "Copied ✓"; return;
    }
    if (a === "disable" && !confirm("Turn off the link? Anyone who has it won't be able to open it.")) return;
    if (a === "regenerate" && !confirm("Make a new link? The old one will stop working.")) return;
    if (a === "enable" || a === "disable" || a === "regenerate") openShareSheet(a);
  });

  /* Order decisions are per difference and never write to the site-walk store. */
  const supEl = $(".vf-sup"), canReview = Array.isArray(opts.reviews) && !!opts.saveReview;
  let supOpen = false, supExpanded = true, queue = "order", pendingReview = false, reviewMessage = "";
  const reasonNames = { TYPE:"Window / door type", COUNT:"Quantity", PANELS:"Panels", SIZE:"Unit size", MO_RULE:"Masonry size", NOT_ORDERED:"Missing order" };
  function comparison(o, code) {
    const a = o.plan || {}, b = o.order || {}, name = type => type === "PIC" ? "Fixed" : (TYPE_LABEL[type] || type || "").replace(/^./, c => c.toUpperCase());
    if (code === "TYPE") return [name(a.type), name(b.type), name(b.type)];
    if (code === "COUNT") return [a.count, b.type === "FRENCH" ? b.panels || b.units : b.units, "Quantity"];
    if (code === "PANELS") return [a.panels, b.panels, "Panel count"];
    if (code === "SIZE") return [pair(a.size), pair(b.unit), "Unit size"];
    if (code === "MO_RULE") return [pair(o.ruleMO), pair(o.mo), "Masonry size"];
    return [a.callout || pair(a.size), "Missing", null];
  }
  function reviewCard(o,f) {
    const [plan,order,what] = comparison(o, f.code), done = confirmed(o,f);
    return `<article class="vf-review${done ? " done" : ""}">
      <button class="vf-review-id" data-sup-id="${esc(o.id)}"><b class="vf-tag sm ${done ? "confirmed" : o.status}">${esc(o.id)}</b><span>${esc(o.room || o.name)}<small>${reasonNames[f.code]}${o.order?.line ? " · Line " + esc(o.order.line) : ""}</small></span>${icon("M9 6l6 6-6 6")}</button>
      <div class="vf-versus"><div><small>${f.code === "MO_RULE" ? "Rule" : "Plan"}</small>${esc(plan)}</div><div><small>Order</small>${esc(order)}</div></div>
      ${what ? `<button class="vf-decide" data-review="${f.code}" data-id="${esc(o.id)}" ${!canReview || pendingReview ? "disabled" : ""}>${done ? "Reopen " + esc(reasonNames[f.code].toLowerCase()) : "✓ " + esc(what) + " is correct"}</button>` : "<p>Locate the missing order before confirming.</p>"}
    </article>`;
  }
  function siteLine(o) {
    const r = walkState.results[o.id], more = reasonsOf(r).slice(1).map(t => REASON_LABEL[t]);
    const mode = modeFor(o, r.mode || "mo"), target = sizeOf(o,mode);
    const differences = [r.w,r.h].map((value,i) => {
      const m = parseIn(value); if (m == null || m === target[i]) return "";
      return (i ? "H " : "W ") + (m > target[i] ? "+" : "") + frac(m - target[i]);
    }).filter(Boolean);
    return `<small>${LBL[mode]} target · ${pair(target)}</small>${r.w || r.h ? `<em>Measured <b>${esc(r.w || "—")} × ${esc(r.h || "—")}</b></em>` : ""}
      ${differences.length ? `<em class="d">${differences.join(" · ")}</em>` : ""}
      <em>${esc([...more, r.note].filter(Boolean).join(" · "))}</em>`;
  }
  function renderSup() {
    invalidate();
    const open = [], done = [], site = badGroups();
    const bigger = OPS.filter(o => bigOf(o, walkState.results[o.id]));
    const different = OPS.filter(o => {
      const r = walkState.results[o.id];
      if (!r || r.status === "bad" || bigOf(o,r)) return false;
      const target = sizeOf(o, modeFor(o,r.mode || "mo"));
      return [r.w,r.h].some((value,i) => { const m = parseIn(value); return m != null && Math.abs(m - target[i]) > R.fieldOk; });
    });
    if (different.length) site.push(["measured","Measurement differs",different]);
    if (bigger.length) site.push(["bigger","Verified oversize",bigger]);
    const ids = new Set(site.flatMap(([, , list]) => list.map(o => o.id)));
    for (const o of OPS) for (const f of o.flags) {
      if (!reasonNames[f.code]) continue;
      if (confirmed(o,f)) done.push({o,f});
      else { open.push({o,f}); ids.add(o.id); }
    }
    const badge = $("[data-sup-badge]"); badge.hidden = job.job.planOnly || !ids.size; badge.textContent = ids.size;
    const orderBadge = $("[data-orders]"), n = OPS.reduce((n,o) => n + o.flagCount,0);
    orderBadge.hidden = job.job.planOnly || !n; orderBadge.textContent = n;
    for (const o of OPS) if (o.tagEl) o.tagEl.classList.toggle("sup", ids.has(o.id));
    $(".vf").classList.toggle("sup-on",supOpen);
    if (!supOpen) { supEl.hidden = true; return; }
    const oldScroll = supEl.querySelector(".vf-sup-body")?.scrollTop || 0;
    const groups = new Map(), count = site.reduce((n,[,,list]) => n + list.length,0);
    const reviewItems = queue === "done" ? done : open;
    reviewItems.sort((a,b) => Number(b.f.code === "TYPE") - Number(a.f.code === "TYPE"));
    for (const item of reviewItems) {
      const v = item.o.order?.vendor || "No order";
      if (!groups.has(v)) groups.set(v, []);
      groups.get(v).push(item);
    }
    const title = ids.size ? `${ids.size} opening${ids.size === 1 ? "" : "s"} to review` : "No open issues";
    const siteHTML = () => site.map(([key,label,list]) => `<h4>${esc(label)} <span>${list.length}</span></h4>${list.map(o => `<button class="vf-sup-item" data-sup-id="${esc(o.id)}"><b class="vf-tag sm ${key === "bigger" || key === "measured" ? "warn" : "error"}">${esc(o.id)}</b><span><strong>${esc(o.room || o.name)}</strong><small>${esc(o.order?.vendor)}${o.order?.line ? " · Line " + esc(o.order.line) : ""}</small>${siteLine(o)}</span><i>›</i></button>`).join("")}`).join("");
    const orderHTML = () => [...groups].map(([v,list]) => `<h4>${esc(v)} <span>${list.length}</span></h4>${list.map(({o,f}) => reviewCard(o,f)).join("")}`).join("");
    supEl.innerHTML = `<button class="vf-sup-head" data-sup="toggle" aria-expanded="${supExpanded}"><b>Supplier review</b><span>${title}</span><i>▾</i></button>
      <div class="vf-sup-tabs">${[["order","Order",open.length],["site","Site",count],["done","Confirmed",done.length]].map(([k,t,n]) => `<button data-queue="${k}" aria-pressed="${queue === k}">${t} <b>${n}</b></button>`).join("")}</div>
      <div class="vf-notice" role="status">${esc(reviewMessage || (!canReview && queue === "order" ? "Order confirmations are unavailable. You can still review differences and edit site checks." : ""))}</div>
      <div class="vf-sup-body">
        <p class="vf-mute">${queue === "order" ? "Confirm each intentional change. Tap an opening to inspect it in 3D." : queue === "site" ? "Tap an opening to check measurements or edit the site result." : "These differences were accepted as ordered. Reopen any item to review it again."}</p>
        ${(queue === "site" ? siteHTML() : orderHTML()) || `<p class="vf-empty">${queue === "site" ? "No site issues flagged." : queue === "done" ? "No decisions yet." : "All order differences reviewed."}</p>`}
      </div>`;
    supEl.classList.toggle("open", supExpanded);
    supEl.hidden = false;
    supEl.querySelector(".vf-sup-body").scrollTop = oldScroll;
  }
  async function decide(b) {
    if (pendingReview || !canReview) return;
    const o = OPS.find(x => x.id === b.dataset.id), f = o.flags.find(x => x.code === b.dataset.review);
    const accept = !confirmed(o,f);
    pendingReview = true; reviewMessage = "Saving…"; renderSup();
    try {
      const saved = await opts.saveReview({p_opening:o.id,p_code:f.code,p_confirm:accept,p_plan:o.plan,p_order:o.order});
      if (disposed) return;
      if (saved !== true) { reviewMessage = "The order or link changed. Reload to review the latest version."; return; }
      record(o,f,accept);
      reviewMessage = o.id + (accept ? " confirmed · see Confirmed to reopen" : " reopened · see Order");
      if (o.marks) o.marks[1].material.color.set(PLAN_COL[o.status]);
      if (o.tagEl) {
        o.tagEl.classList.toggle("flag-error",o.status === "error"); o.tagEl.classList.toggle("flag-warn",o.status === "warn");
        o.tagEl.innerHTML = esc(o.id) + (o.flagCount ? "<em>!</em>" : "");
      }
      renderList();
      if (selected === o && !walking) { renderPanel(o); applyLayers(null); }
      if (tab === "order") renderOrder();
    } catch (_) { reviewMessage = "Could not save. Check your connection and try again."; }
    finally { pendingReview = false; if (!disposed) renderSup(); }
  }
  function toggleSup(force, keepList) {
    supOpen = force === undefined ? !supOpen : force; supExpanded = true;
    reviewMessage = "";
    if (supOpen) { jump.hidden = true; if (size().w > 820) list.classList.add("hide"); else list.classList.remove("show"); }
    else if (!keepList && size().w > 820 && !selected && !walking) list.classList.remove("hide");   // desktop: the list comes back where it was
    const btn = $('[data-vf="supplier"]'); if (btn) btn.classList.toggle("on", supOpen);
    renderSup(); updateView();
    if (selected && !walking && !supOpen) frameOpening(selected);
  }
  on(supEl, "click", e => {
    const filter = e.target.closest("[data-queue]");
    if (filter) { queue = filter.dataset.queue; reviewMessage = ""; renderSup(); supEl.querySelector(".vf-sup-body").scrollTop = 0; return; }
    const action = e.target.closest("[data-review]");
    if (action) { decide(action); return; }
    const it = e.target.closest("[data-sup-id]");
    if (it) { const o = OPS.find(x => x.id === it.dataset.supId); supExpanded = false; renderSup(); select(o); renderSup(); return; }
    const b = e.target.closest("[data-sup]"); if (!b) return;
    if (b.dataset.sup === "toggle") { supExpanded = !supExpanded; renderSup(); if (!supExpanded && selected) frameOpening(selected); }
    else if (b.dataset.sup === "close") toggleSup(false);
  });

  // Phone "Overview" button: from any screen, close whatever is open and fly back to the
  // whole house. A walk in progress ends (its position is kept, so Walk site → Resume).
  function goHome() {
    sheetEl.hidden = true; $(".vf-modal").hidden = true;
    if (walking) { walking = false; root.querySelector(".vf").classList.remove("walking"); walkEl.hidden = true; }
    if (supOpen) toggleSup(false, true);
    list.classList.remove("show");
    if (tab !== "3d") setTab("3d");
    if (unboxed || tweens.has("fold")) setUnboxed(false,true);
    roofGroup.visible = true; $('[data-vf="roof"]').classList.add("on");
    overview();
  }

  function startWalk(i) {
    if (supOpen) toggleSup(false);
    if (unboxed || tweens.has("fold")) setUnboxed(false, true);
    topView = false; viewButtons();
    sheetEl.hidden = true; walking = true; root.querySelector(".vf").classList.add("walking");
    panel.classList.remove("show"); list.classList.add("hide"); list.classList.remove("show");
    roofGroup.visible = true; $('[data-vf="roof"]').classList.add("on");
    walkEl.hidden = false; walkGo(i);
  }
  function endWalk(showSummary) {
    walking = false; root.querySelector(".vf").classList.remove("walking"); walkEl.hidden = true;
    overview(); if (showSummary) openWalkSheet(true);
  }
  function walkGo(i) {
    if (i >= walkOrder.length) { walkState.i = walkOrder.length - 1; saveWalk(); endWalk(true); return; }
    i = Math.max(0, i); walkState.i = i; saveWalk();
    const o = walkOrder[i], mode = modeFor(o, walkState.mode);
    selected = o;
    Object.assign(L, { mo: mode === "mo", ro: mode === "ro", unit: mode === "unit" });
    renderWalk(o, i, mode);
    updateView();
    applyLayers(null);
    if (mode === "ro") flyPieces(o.lum, true, o.id + "ro");
    if (mode === "unit") flyPieces(o.un, true, o.id + "unit");
    OPS.forEach(p => p.tagEl && p.tagEl.classList.toggle("sel", p === o));
    frameOpening(o);
  }
  function renderWalk(o, i, mode) {
    const r = walkState.results[o.id], sz = sizeOf(o, mode);
    const others = ["mo", "ro", "unit"].filter(k => k !== mode && sizeOf(o, k)).map(k => `${LBL[k]} ${pair(sizeOf(o, k))}`).join(" · ");
    const swapped = mode !== walkState.mode ? `<b>${o.struct === "frame" ? "Stick framed, showing the rough opening." : "No " + LBL[walkState.mode].toLowerCase() + " size, showing " + LBL[mode].toLowerCase() + "."}</b> ` : "";
    const flag = remaining(o).find(f => f.sev !== "info");
    walkEl.innerHTML = `<div class="vf-wcard">
      <div class="vf-wprog">${walkOrder.map((p, j) => { const s = walkState.results[p.id]?.status || ""; return `<i class="${j === i ? "cur " : ""}${s}" data-wj="${j}"></i>`; }).join("")}</div>
      <div class="vf-wtop"><span class="vf-tag ${o.status}">${esc(o.id)}</span><div class="vf-wname"><b>${esc(o.name)}</b><small>${esc(o.room)} · ${faceName(o.n)} · ${o.struct === "block" ? "CMU" : "wood frame"}</small></div><span class="vf-wcount">${i + 1}<small>/${walkOrder.length}</small></span><button data-w="end" class="vf-wend" aria-label="End walk">End</button></div>
      <div class="vf-wsize ${mode}"><div><small>${LBL[mode]} width</small><b>${frac(sz[0])}</b></div><div><small>${LBL[mode]} height</small><b>${frac(sz[1])}</b></div></div>
      <div class="vf-wsub">${swapped}${others}</div>
      ${flag ? `<div class="vf-wflag ${flag.sev}">⚠ ${esc(flag.msg)}</div>` : ""}
      ${r?.status ? `<div class="vf-wres ${r.status}">${r.status === "ok" ? (bigOf(o, r) ? `✓ Right, bigger: ${bigText(o, bigOf(o, r), true)}` : "✓ Already verified") : `✗ ${reasonsOf(r).map(t => REASON_LABEL[t]).join(", ") || "Marked not right"}`}${r.note ? ": " + esc(r.note) : ""}</div>` : ""}
      ${mode !== "unit" ? `<button data-w="big" class="vf-wbig">✓ Right, but bigger…</button>` : ""}
      </div><div class="vf-wbar">
      <div class="vf-wbtns"><button data-w="prev" class="nav" aria-label="Previous opening">‹</button><button data-w="bad" class="bad" aria-label="Not right">✗ Fix</button><button data-w="ok" class="ok" aria-label="Right, next">✓ Right</button><button data-w="next" class="nav" aria-label="Skip to next">›</button></div>
      <div class="vf-wfoot"><span>Clockwise · ${LBL[mode]}</span><button data-w="end">End walk</button></div></div>`;
  }
  function renderNote(o) {
    const r = walkState.results[o.id] || {};
    walkEl.innerHTML = `<div class="vf-wcard note">
      <div class="vf-wtop"><span class="vf-tag error">${esc(o.id)}</span><div class="vf-wname"><b>✗ What's wrong?</b><small>${esc(o.name)} · should be ${LBL[modeFor(o, walkState.mode)]} ${pair(sizeOf(o, modeFor(o, walkState.mode)))}</small></div></div>
      <div class="vf-reasons">${REASONS.map(([k, l]) => `<button data-reason="${k}" class="${reasonsOf(r).includes(k) ? "on" : ""}">${l}</button>`).join("")}</div>
      <textarea class="vf-wnote" rows="2" placeholder="Note (optional), e.g. 2nd floor not framed yet">${esc(r.status === "bad" ? r.note || "" : "")}</textarea>
      <div class="vf-win"><input class="mw" inputmode="decimal" aria-label="Measured width in inches" placeholder="Width (in)" value="${esc(r.w || "")}"><input class="mh" inputmode="decimal" aria-label="Measured height in inches" placeholder="Height (in)" value="${esc(r.h || "")}"></div>
      <div class="vf-wbtns two"><button data-w="cancel" class="nav">Cancel</button><button data-w="savebad" class="bad">Save &amp; next</button></div></div>`;

    updateView();
  }
  function renderBig(o) {
    const r = walkState.results[o.id] || {}, mode = modeFor(o, walkState.mode), sz = sizeOf(o, mode), b = (r.mode === mode && bigOf(o, r)) || { dw: 0, dh: 0 };
    const chips = (k, cur) => BIG_STEPS.map(v => `<button data-big-${k}="${v}" class="${Math.abs(cur - v) < 1e-6 ? "on" : ""}">${v ? "+" + frac(v) : "Same"}</button>`).join("");
    walkEl.innerHTML = `<div class="vf-wcard note big">
      <div class="vf-wtop"><span class="vf-tag ok">${esc(o.id)}</span><div class="vf-wname"><b>✓ Right, but bigger</b><small>${esc(o.name)} · ${LBL[mode]} should be ${pair(sz)}</small></div></div>
      <div class="vf-bigrow"><small>Width bigger by</small><div class="vf-bigchips">${chips("w", b.dw)}</div></div>
      <div class="vf-bigrow"><small>Height bigger by</small><div class="vf-bigchips">${chips("h", b.dh)}</div></div>
      <div class="vf-bigout"></div>
      <textarea class="vf-wnote" rows="1" placeholder="Note (optional)">${esc(r.status === "ok" ? r.note || "" : "")}</textarea>
      <p class="vf-mute vf-bighint">More than 1½"? Go back and mark it ✗ Too big.</p>
      <div class="vf-wbtns two"><button data-w="cancel" class="nav">Cancel</button><button data-w="savebig" class="ok">Save &amp; next</button></div></div>`;
    const out = () => {
      const dw = +walkEl.querySelector("[data-big-w].on")?.dataset.bigW || 0, dh = +walkEl.querySelector("[data-big-h].on")?.dataset.bigH || 0;
      walkEl.querySelector(".vf-bigout").innerHTML = dw || dh ? `${canBuck(o,mode) ? "Add bucking · " : ""}${bigText(o, { dw, dh }, false, mode)}` : "Pick how much bigger it measured.";
      walkEl.querySelector('[data-w="savebig"]').disabled = !(dw || dh);
    };
    walkEl.querySelectorAll("[data-big-w],[data-big-h]").forEach(btn => btn.onclick = () => { const k = btn.dataset.bigW !== undefined ? "w" : "h"; walkEl.querySelectorAll(`[data-big-${k}]`).forEach(x => x.classList.toggle("on", x === btn)); out(); });
    out(); updateView();
  }
  on(walkEl, "click", e => {
    const j = e.target.closest("[data-wj]"); if (j) { walkGo(+j.dataset.wj); return; }
    const rb = e.target.closest("[data-reason]"); if (rb) { rb.classList.toggle("on"); return; }
    const b = e.target.closest("[data-w]"); if (!b) return;
    const a = b.dataset.w, i = walkState.i, o = walkOrder[i];
    if (a === "ok") { const prev = walkState.results[o.id] || {}, big = (prev.tags || []).includes("oversize"); walkState.results[o.id] = { status: "ok", mode: modeFor(o, walkState.mode), ts: Date.now(), w: big ? "" : prev.w, h: big ? "" : prev.h, tags: [] }; persist(o.id); decorate(); walkGo(i + 1); }
    else if (a === "bad") renderNote(o);
    else if (a === "big") renderBig(o);
    else if (a === "savebig") {
      const mode = modeFor(o, walkState.mode), sz = sizeOf(o, mode), dw = +walkEl.querySelector("[data-big-w].on")?.dataset.bigW || 0, dh = +walkEl.querySelector("[data-big-h].on")?.dataset.bigH || 0;
      walkState.results[o.id] = { status: "ok", mode, ts: Date.now(), tags: ["oversize"], note: walkEl.querySelector("textarea").value.trim(), w: frac(sz[0] + dw).replace('"', ""), h: frac(sz[1] + dh).replace('"', "") };
      persist(o.id); decorate(); walkGo(i + 1);
    }
    else if (a === "savebad") {
      const tags = [...walkEl.querySelectorAll("[data-reason].on")].map(x => x.dataset.reason);
      walkState.results[o.id] = { status: "bad", mode: modeFor(o, walkState.mode), ts: Date.now(), tags, note: walkEl.querySelector("textarea").value.trim(), w: walkEl.querySelector(".mw").value.trim() || walkState.results[o.id]?.w || "", h: walkEl.querySelector(".mh").value.trim() || walkState.results[o.id]?.h || "" };
      persist(o.id); decorate(); walkGo(i + 1);
    }
    else if (a === "cancel") { renderWalk(o, i, modeFor(o, walkState.mode)); updateView(); }
    else if (a === "prev") walkGo(i - 1);
    else if (a === "next") walkGo(i + 1);
    else if (a === "end") endWalk(true);
  });

  /* ---------------- picking ---------------- */
  const ray = new THREE.Raycaster(), ptr = new THREE.Vector2(); let down = null;
  const toPtr = e => { const r = renderer.domElement.getBoundingClientRect(); ptr.set((e.clientX - r.left) / r.width * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1); };
  on(renderer.domElement, "pointerdown", e => { down = [e.clientX, e.clientY]; tweens.delete("cam"); });
  on(renderer.domElement, "pointerup", e => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return;
    toPtr(e); ray.setFromCamera(ptr, camera);
    if(bp){
      if(measuring){measureTap();return;}
      const now=performance.now();
      if(lastTap&&now-lastTap.t<350&&Math.hypot(e.clientX-lastTap.x,e.clientY-lastTap.y)<36){lastTap=null;bpDoubleTap();return;}
      lastTap={t:now,x:e.clientX,y:e.clientY}; closeCard(); showLevel(false); return;
    }
    if(inside){
      const door=ray.intersectObjects(interior.hits,false)[0]?.object.userData.door;
      if(door)showInside(door);
      return;
    }
    const hit = ray.intersectObjects(roofGroup.visible ? [...hitboxes, wallGroup, roofGroup] : [...hitboxes, wallGroup], true)[0];
    if (hit && hit.object.userData.o) select(hit.object.userData.o);
  });
  on(renderer.domElement, "pointermove", e => { toPtr(e); ray.setFromCamera(ptr, camera); renderer.domElement.style.cursor = ray.intersectObjects(inside?interior.hits:hitboxes, false)[0] ? "pointer" : ""; });
  on(window, "keydown", e => {
    if (e.key !== "Escape") return;
    if (tab === "workshop") { setTab(returnTab); return; }
    if (inside) {leaveInside();goHome();return;}
    if (elevAt >= 0) {leaveElev();goHome();return;}
    if (bp) { const lv = zoomEl.querySelector(".vf-bplevel"); if (lv && !lv.hidden) {showLevel(false);return;} if (pinSel) {closeCard();return;} if (measuring) {setMeasuring(false);return;} leaveBlueprint();goHome();return;}
    if (toolsEl.classList.contains("more-open")) { setMore(false); return; }
    if (!$(".vf-modal").hidden) { $(".vf-modal").hidden = true; return; }
    if (list.classList.contains("show")) { list.classList.remove("show"); return; }
    if (!sheetEl.hidden) sheetEl.hidden = true; else if (walking) endWalk(false); else if (supOpen && supExpanded) toggleSup(false); else if (selected) overview(); else if (unboxed) setUnboxed(false);
  });

  /* ---------------- resize / loop ---------------- */
  let lastWidth = 0;
  function resize() {
    if (tab !== "3d") return;
    invalidate();
    const { w, h } = size(); renderer.setSize(w, h); labelR.setSize(w, h);
    lineMats.forEach(m => m.resolution.set(w, h)); updateView();
    if (lastWidth && lastWidth !== w) {
      applyLayers(null);
      if (unboxed) { layoutWalls(); setFold(1); }
      if (selected) frameOpening(selected); else overview();
    }
    lastWidth = w;
  }
  const ro = new ResizeObserver(resize); ro.observe(stage); disposers.push(() => ro.disconnect());
  resize();
  // phones: tags start off (they crowd a small screen); the Tags toggle in More turns them on
  if (size().w <= 820) { showTags = false; $('[data-vf="tags"]').classList.remove("on"); }
  camera.position.copy(homePos()); controls.target.copy(HOME_T);
  renderList(); applyLayers(null); decorate();
  const viewDir = new THREE.Vector3(), rayDir = new THREE.Vector3(), occl = new THREE.Raycaster();
  // Test solid surfaces only. Roof outline lines have a large ray hit tolerance.
  const walls = ghostables.filter(m => m.parent === scene), roofs = [];
  wallGroup.traverse(m => { if (m.isMesh) walls.push(m); });
  roofGroup.traverse(m => { if (m.isMesh) roofs.push(m); });
  const withRoof = walls.concat(roofs);
  function headVisible(o) {
    if (selected || tweens.has("fold") || !(showTags || (supOpen && o.tagEl.classList.contains("sup")))) return false;
    if (unboxed) return true;
    // Show both elevations on a diagonal, suppress grazing, overhead and reverse views.
    if (viewDir.dot(o.n) > -.55) return false;
    o.tagObj.getWorldPosition(rayDir).sub(camera.position);
    const dist = rayDir.length();
    // Across a wide view the far end of a visible wall is more oblique than its center.
    if (rayDir.dot(o.n) > -.2 * dist) return false;
    occl.set(camera.position, rayDir.normalize()); occl.far = dist - .05;
    return !occl.intersectObjects(roofGroup.visible ? withRoof : walls, false).length;
  }
  const tagPriority = OPS.filter(o => o.tagObj).sort((a,b) => b.flagCount - a.flagCount);
  renderer.setAnimationLoop(now => {
    if (tab !== "3d") return;
    for (const [k, t] of tweens) { const p = Math.max(0, Math.min(1, (now - t.t0) / t.dur)); t.fn(p); if (p >= 1) { tweens.delete(k); t.done && t.done(); } }
    controls.update();
    // Keep the device idle between interactions. Redraw once more after a
    // transition for current occlusion and the final label positions.
    if (!dirty && !tweens.size) return;
    dirty = tweens.size > 0;
    const near = Math.min(2, Math.max(.1, camera.position.distanceTo(controls.target) * .015));
    if (Math.abs(near - camera.near) > .02) { camera.near = near; camera.updateProjectionMatrix(); }
    if(interior)interior.group.visible=!roofGroup.visible && !unboxed && !foldK && !walking && !modelHidden;
    { const planView = topView || inside; if (!planView) shadowOverride = null;
      const want = planView ? !!shadowOverride : shadowPref;
      if (sun.castShadow !== want) { sun.castShadow = want; shadowCatcher.visible = want; $('[data-vf="shadows"]')?.classList.toggle("on", want); } }
    planMesh.visible = planOn && planReady && (!roofGroup.visible || topView || inside) && !unboxed && !foldK;
    paper.visible = planMesh.visible;
    elevLabels.forEach(l => l.visible = !inside && !selected && !unboxed && !foldK);
    flatLabels.forEach(l => l.visible = unboxed && foldK === 1 && !selected);
    renderer.render(scene, camera);
    // Use the same world transforms as the rendered walls, even just after refolding.
    camera.getWorldDirection(viewDir);
    for (const o of tagPriority) o.tagObj.visible = !inside && !bp && headVisible(o);
    labelR.render(scene, camera);
    // Reserve label space for flagged openings first when zoomed out.
    const used = unboxed ? flatLabels.filter(l => l.visible).map(l => l.element.getBoundingClientRect()) : [];
    for (const o of tagPriority) {
      if (!o.tagObj.visible || o.tagEl.style.display === "none") continue;
      const r = o.tagEl.getBoundingClientRect();
      const overlap = used.some(b => r.left < b.right+3 && r.right > b.left-3 && r.top < b.bottom+3 && r.bottom > b.top-3);
      o.tagEl.style.visibility = overlap ? "hidden" : "";
      if (!overlap) used.push(r);
    }
  });
  $(".vf-loading").remove();
  setTimeout(() => { const h = root.querySelector(".vf-hint"); if (h) h.style.opacity = 0; }, 6000);
  if (opts.initialTab === "order") setTab("order");
  renderSup();
  if (opts.initialView === "supplier") toggleSup(true);
  // reopened after switching Sun mode: put the user back where they were
  if (opts.resume) {
    const r = opts.resume;
    if (r.unboxed) setUnboxed(true);
    if (r.supOpen != null) { queue = r.queue; toggleSup(r.supOpen); supExpanded = r.supExpanded; renderSup(); }
    if (r.tab === "order") setTab("order");
    else if (r.walk != null) startWalk(r.walk);
    else if (r.select) { const o = OPS.find(x => x.id === r.select); if (o) select(o); }
  }

  return {
    job, roofWarnings, walkOrder: () => walkOrder.map(o => o.id), startWalk,
    applyRemote(id, rec) { if (rec) walkState.results[id] = rec; else delete walkState.results[id]; decorate(); if (tab === "order") renderOrder(); }, select: (id) => select(OPS.find(o => o.id === id)), overview, setTab, showSupplier: () => toggleSup(true),
    destroy() {
      workshop?.hide(); disposed = true; controls.dispose(); renderer.setAnimationLoop(null); disposers.forEach(f => { try { f(); } catch (_) {} });
      scene.traverse(o => { if (o.geometry) o.geometry.dispose(); const m = o.material; if (m) (Array.isArray(m) ? m : [m]).forEach(x => { x.map && x.map.dispose(); x.dispose(); }); });
      renderer.dispose(); root.innerHTML = "";
    }
  };
}
