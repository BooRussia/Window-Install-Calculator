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
  const r = s.match(/^(\d+(?:\.\d+)?)?\s*-?\s*(?:(\d+)\/(\d+))?$/); if (!r || (!r[1] && !r[2])) return null;
  return ft * 12 + (r[1] ? +r[1] : 0) + (r[2] ? +r[2] / +r[3] : 0);
}
// ✗ reasons the crew taps on the site walk (stored as short codes in verify_checks.tags)
const REASONS = [["not_built", "Not built yet"], ["too_small", "Too small"], ["too_big", "Too big"], ["wrong_height", "Wrong height"], ["wrong_spot", "Wrong location"], ["out_of_square", "Out of square"]];
const REASON_LABEL = Object.fromEntries(REASONS);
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
    if (!ord) add("info", "NOT_ORDERED", "Not on any of these orders. Sizes are from the plan callout.");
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
    skyTop: 0x030820, skyMid: 0x0c1838, skyHorizon: 0x22304f, glow: 0xc9a558, glowAmt: 0.3,
    fog: 0x141f38, ground: 0x0b1326, groundNear: 0x1a2742, gridMinor: 0x3a4a66, gridMajor: 0xc9a558, gridAlpha: 0.8,
    hard: 0x323b4b, lawn: 0x14261f, hemiSky: 0x9db7ff, hemiGround: 0x1a2030, hemi: 0.75, key: 0xffe2b8, keyI: 2.3, fill: 0x6f94ff, fillI: 0.45,
    roof: 0x59606b, roofEdge: 0x1c2027, shadow: 0.45, stars: true, exposure: 1.05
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
    fog: 0xdfe4e6, ground: 0xc9d0c6, groundNear: 0xdbe0d6, gridMinor: 0xa9b3aa, gridMajor: 0xb58f4a, gridAlpha: 0.7,
    hard: 0xd2cfc8, lawn: 0xc9d8be, hemiSky: 0xffffff, hemiGround: 0x9aa7b4, hemi: 1.05, key: 0xfff4e2, keyI: 1.9, fill: 0xbcd4ff, fillI: 0.3,
    roof: 0x4b5058, roofEdge: 0x2c3036, shadow: 0.3, stars: false, exposure: 1.0
  }
};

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
  const on = (t, ev, fn, o) => { t.addEventListener(ev, fn, o); disposers.push(() => t.removeEventListener(ev, fn, o)); };

  /* ---------------- DOM shell ---------------- */
  const flagTotal = job.openings.reduce((n, o) => n + o.flagCount, 0);
  // one colour per supplier, used for the top edge of each opening's frame and the colour key
  const VENDOR_PAL = [0x3b82f6, 0xc084fc, 0xf472b6, 0x22d3ee, 0xfb923c, 0xe2e8f0];
  const vendors = [...new Set(job.openings.filter(o => !o.byOthers && o.order && o.order.vendor).map(o => o.order.vendor))];
  root.innerHTML = `
  <div class="vf" data-vf-theme="${themeName}">
    <div class="vf-top">
      ${opts.onClose ? `<button class="vf-back" data-vf="close" aria-label="Back to Anchor">‹</button>` : ""}
      <div class="vf-brand"><img src="/brand/anchor-mark.png" alt="" onerror="this.style.display='none'"><div><b>OPENING VERIFIER</b><small>${esc(job.job.name)}</small></div></div>
      <div class="vf-tabs" role="tablist">
        <button class="on" data-vf-tab="3d" role="tab">3D</button>
        <button data-vf-tab="order" role="tab">Order sheet${flagTotal ? `<span class="vf-badge">${flagTotal}</span>` : ""}</button>
      </div>
      <div class="vf-sp"></div>
      <span class="vf-sync" data-vf-sync hidden></span>
      <button class="vf-homebtn" data-vf="gohome" aria-label="Back to overview" title="Back to overview"><svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 9.5 10 3.5l7 6"/><path d="M5 8.5V16.5h10V8.5"/></svg><span>Overview</span></button>
      <div class="vf-tools" data-vf-3dtools>
        ${opts.initialView === "supplier" ? "" : `<button class="vf-btn gold" data-vf="walk">Walk site</button>`}
        <button class="vf-btn${opts.initialView === "supplier" ? " gold" : ""}" data-vf="supplier"><span class="vf-lg">Supplier info</span><span class="vf-sm">Supplier</span><span class="vf-badge" data-sup-badge hidden></span></button>
        <button class="vf-btn" data-vf="list">List</button>
        <button class="vf-btn vf-morebtn" data-vf="more" aria-haspopup="true" aria-expanded="false">More <i>▾</i></button>
        <!-- desktop: inline buttons · phone: the More menu -->
        <div class="vf-sec" role="menu">
          ${opts.share ? `<button class="vf-btn" data-vf="share">Share</button>` : ""}
          <button class="vf-btn" data-vf="home">Overview</button>
          <button class="vf-btn" data-vf="top">Top view</button>
          <button class="vf-btn" data-vf="unbox" title="Lay every wall flat on the ground">Unboxed</button>
          <button class="vf-btn on" data-vf="roof">Roof</button>
          <button class="vf-btn on" data-vf="tags">Tags</button>
          <button class="vf-btn" data-vf="rules">Rules</button>
          ${opts.onSunMode ? `<button class="vf-btn${themeName === "paper" ? " on" : ""}" data-vf="sun" title="High-contrast black-on-white for bright sun">Sun mode</button>` : ""}
        </div>
      </div>
    </div>
    <div class="vf-stage">
      <div class="vf-canvas"></div>
      <div class="vf-labels"></div>
      <aside class="vf-list"></aside>
      <section class="vf-panel"></section>
      <div class="vf-layers">
        <button data-l="mo"><i></i>Masonry</button><button data-l="ro"><i></i>Rough</button><button data-l="unit"><i></i>Unit</button>
      </div>
      <div class="vf-legend">
        <button class="vf-keybtn" data-vf="key" aria-expanded="false">Color key <i>▴</i></button>
        <div class="vf-key">
          <div class="vf-keyframe"><svg viewBox="0 0 44 54" width="34" height="42" aria-hidden="true"><path d="M5 5h34" stroke="#3b82f6" stroke-width="4"/><path d="M5 5v44M39 5v44" stroke="#22c55e" stroke-width="4"/><path d="M5 49h34" stroke="#facc15" stroke-width="5"/></svg>
            <div><b>Top</b> supplier · <b>Sides</b> plan vs order · <b>Bottom</b> site walk</div></div>
          <div class="vf-keyrow"><b>Top</b>${vendors.map((v, i) => `<span><i style="background:${"#" + VENDOR_PAL[i % VENDOR_PAL.length].toString(16).padStart(6, "0")}"></i>${esc(v)}</span>`).join("")}</div>
          <div class="vf-keyrow"><b>Sides</b><span><i style="background:#22c55e"></i>Matches plan</span><span><i style="background:#f59e0b"></i>Check</span><span><i style="background:#ef4444"></i>Plan ≠ order</span></div>
          <div class="vf-keyrow"><b>Bottom</b><span><i style="background:#22c55e"></i>✓ Right</span><span><i style="background:#facc15"></i>✓ Bigger, buck out</span><span><i style="background:#ef4444"></i>✗ Not right</span><span><i class="none"></i>Not checked</span></div>
        </div>
      </div>
      <div class="vf-hint">Drag to spin · pinch or scroll to zoom · tap an opening</div>
      <div class="vf-walk" hidden></div>
      <div class="vf-sup" hidden></div>
      <div class="vf-sheet" hidden></div>
      <div class="vf-loading">Building model…</div>
    </div>
    <div class="vf-order" hidden></div>
    <div class="vf-modal" hidden><div class="vf-card">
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
  const labelR = new CSS2DRenderer({ element: labelsEl });

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(TH.fog, 230, 560);
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 2000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true; controls.dampingFactor = 0.09; controls.maxPolarAngle = Math.PI * 0.495;
  controls.minDistance = 3; controls.maxDistance = 420;

  const [CX, CY] = M.center, UP = new THREE.Vector3(0, 1, 0);
  const HOME_T = new THREE.Vector3(2, 5, 2), HOME_OFF = new THREE.Vector3(-94, 55, 78), HOME_D = HOME_OFF.length(), HOME_DIR = HOME_OFF.clone().normalize();
  const HOME_PTS = [...M.outline.flatMap(p => [new THREE.Vector3(p[0] - CX, 0, p[1] - CY), new THREE.Vector3(p[0] - CX, 20, p[1] - CY)]),
    ...(M.elevations || []).map(([, x, y]) => new THREE.Vector3(x - CX, 0, y - CY))];
  const W = (x, y, h = 0) => new THREE.Vector3(x - CX, h, y - CY);
  const POLY = M.outline.map(p => [p[0], p[1]]);
  function pip([x, y], poly) { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) c = !c; } return c; }

  /* ---- sky dome (gradient + horizon glow) ---- */
  const sky = new THREE.Mesh(new THREE.SphereGeometry(900, 48, 24), new THREE.ShaderMaterial({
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
  if (TH.stars) {
    const n = 700, pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { const u = Math.random() * Math.PI * 2, v = 0.12 + Math.random() * 0.88; const r = 850; pos[i * 3] = Math.cos(u) * Math.sqrt(1 - v * v) * r; pos[i * 3 + 1] = v * r; pos[i * 3 + 2] = Math.sin(u) * Math.sqrt(1 - v * v) * r; }
    const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    scene.add(new THREE.Points(g, new THREE.PointsMaterial({ color: 0xdbe6ff, size: 1.6, sizeAttenuation: false, transparent: true, opacity: 0.7, fog: false })));
  }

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
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(1400, 1400), groundMat);
  ground.rotation.x = -Math.PI / 2; ground.position.y = -0.47; scene.add(ground);
  // depth nudge: the shadow layer sits only 0.03 ft above the ground, so without it phones
  // can't tell which is on top and the shadows flicker as the view moves
  const shadowCatcher = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), new THREE.ShadowMaterial({ opacity: TH.shadow, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
  shadowCatcher.rotation.x = -Math.PI / 2; shadowCatcher.position.y = -0.44; shadowCatcher.receiveShadow = true; scene.add(shadowCatcher);
  const shapeFrom = (poly) => new THREE.Shape(poly.map(p => new THREE.Vector2(p[0] - CX, -(p[1] - CY))));
  const flat = (poly, color, y, depth = 0.05) => { const m = new THREE.Mesh(new THREE.ExtrudeGeometry(shapeFrom(poly), { depth, bevelEnabled: false }), new THREE.MeshStandardMaterial({ color, roughness: 1 })); m.rotation.x = -Math.PI / 2; m.position.y = y; m.receiveShadow = true; scene.add(m); return m; };
  // Driveway / walkway slabs (M.hardscape) are intentionally not drawn: they flickered
  // through the ground and add nothing to verifying openings.
  flat(POLY, 0xd9d6cf, -0.44, 0.4);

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
  const MAT = {
    block: new THREE.MeshStandardMaterial({ map: blockTex, roughness: .95 }),
    frame: new THREE.MeshStandardMaterial({ map: woodTex, roughness: .85 }),
    roof: new THREE.MeshStandardMaterial({ color: TH.roof, roughness: .85, side: THREE.DoubleSide }),
    porch: new THREE.MeshStandardMaterial({ color: TH.roof, roughness: .8 }),
    cmu: new THREE.MeshStandardMaterial({ color: 0xcfccc5, roughness: .95 }),
    timber: new THREE.MeshStandardMaterial({ color: 0xa8784a, roughness: .8 }),
    buck: new THREE.MeshStandardMaterial({ color: 0x9fae6e, roughness: .8 }),
    stud: new THREE.MeshStandardMaterial({ color: 0xe0b874, roughness: .8 }),
    ufr: new THREE.MeshStandardMaterial({ color: 0x1f2226, roughness: .45, metalness: .25 }),
    glass: new THREE.MeshStandardMaterial({ color: 0x8fc8e6, roughness: .05, metalness: .2, transparent: true, opacity: .42, depthWrite: false, side: THREE.DoubleSide }),
    etch: new THREE.MeshStandardMaterial({ color: 0xe9eef2, roughness: .6, transparent: true, opacity: .88, side: THREE.DoubleSide }),
    ohgd: new THREE.MeshStandardMaterial({ color: 0xeef0f2, roughness: .6 }),
    ohgdLine: new THREE.MeshStandardMaterial({ color: 0xb7bec6, roughness: .6 }),
    ohgdGlass: new THREE.MeshStandardMaterial({ color: 0x33414f, roughness: .1 }),
    hw: new THREE.MeshStandardMaterial({ color: 0xb8bcc0, metalness: .8, roughness: .3 }),
    hit: new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }),
  };
  const lineMats = [];
  const lmat = (color, width) => { const m = new LineMaterial({ color, linewidth: width, depthTest: false, transparent: true }); lineMats.push(m); return m; };
  const segs = (arr, mat) => { const g = new LineSegmentsGeometry(); g.setPositions(arr); const l = new LineSegments2(g, mat); l.renderOrder = 20; return l; };

  /* ---------------- walls ---------------- */
  const T_BLOCK = 8 / 12, T_FRAME = 6 / 12;
  // height of the pitched roof over a plan point (0 = no pitched roof there)
  const roofH = (x, y) => { let h = 0; for (const r of M.roofs) { if (x <= r.x0 || x >= r.x1 || y <= r.y0 || y >= r.y1) continue; let d = Math.min(y - r.y0, r.y1 - y); if (r.ends[0] === "hip") d = Math.min(d, x - r.x0); if (r.ends[1] === "hip") d = Math.min(d, r.x1 - x); h = Math.max(h, r.eave + d * r.pitch); } return h; };
  const elements = [];
  M.outline.forEach((p, i) => {
    const q = M.outline[(i + 1) % M.outline.length], et = M.edgeTypes[p[2]];
    const a = [p[0], p[1]], b = [q[0], q[1]];
    elements.push({ a, b, mat: "block", t: T_BLOCK, bottom: et.bottom, top: [[0, et.blockTop], [1, et.blockTop]] });
    if (et.frameTop) elements.push({ a, b, mat: "frame", t: T_FRAME, bottom: et.blockTop, top: et.frameTop });
  });
  for (const fw of (M.frameWalls || [])) elements.push({ ...fw, mat: "frame", t: T_FRAME });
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
    o.s = o.struct === "frame" ? o.sill : (o.kind === "window" ? base + (R.windowHeadMO - o.mo[1]) / 12 : base);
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
  // Tuck wall tops just under the roof. A gable wall's sloped top lies in exactly the same plane as
  // the roof above it, so the two flickered through each other; a centred clerestory wall's outer
  // half stood ~2" proud of the roof edge. Never lower a top past an opening's head.
  for (const el of elements) {
    const sloped = el.top.some(t => Math.abs(t[1] - el.top[0][1]) > .01), drop = el.centered ? .33 : sloped ? .2 : 0;
    if (!drop) continue;
    const head = Math.max(el.bottom, ...el.holes.map(h => h.y1)) + .05;
    el.top = el.top.map(([f, h]) => [f, h > el.bottom + .3 ? Math.max(head, h - drop) : h]);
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
    const mesh = new THREE.Mesh(geo, MAT[el.mat]); mesh.castShadow = mesh.receiveShadow = true;
    // each wall hangs off a pivot on its outside ground line so Unboxed can lay it flat
    el.P = new THREE.Vector3(el.a[0] - CX, 0, el.a[1] - CY); const pv = new THREE.Group(); pv.position.copy(el.P); mesh.position.copy(el.P).negate(); pv.add(mesh); wallGroup.add(pv); el.wallPivot = pv;
  }
  // porch columns / flat porch roofs fade out when an opening is in focus so they never block the view
  const ghostMat = (m) => { const g = m.clone(); g.transparent = true; g.opacity = .14; g.depthWrite = false; return g; };
  const ghostables = [];
  for (const c of (M.columns || [])) { const m = new THREE.Mesh(new THREE.BoxGeometry(c.size, c.h, c.size), MAT[c.mat] || MAT.cmu); m.position.copy(W(c.at[0], c.at[1], c.h / 2)); m.castShadow = true; m.userData.solid = m.material; m.userData.ghost = ghostMat(m.material); scene.add(m); ghostables.push(m); }

  /* ---------------- roofs ---------------- */
  const roofGroup = new THREE.Group(); scene.add(roofGroup);
  function addTris(tris, mat) {
    const g = new THREE.BufferGeometry().setFromPoints(tris); g.computeVertexNormals();
    const m = new THREE.Mesh(g, mat); m.castShadow = m.receiveShadow = true; roofGroup.add(m);
    roofGroup.add(new THREE.LineSegments(new THREE.EdgesGeometry(g, 20), new THREE.LineBasicMaterial({ color: TH.roofEdge })));
  }
  for (const r of M.roofs) {
    const o = 1.0, og = .6, hipW = r.ends[0] === "hip", hipE = r.ends[1] === "hip";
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
  for (const d of (M.dormers || [])) {
    const base = d.roofEave + (d.face - d.roofY0) * d.pitch, xm = (d.x0 + d.x1) / 2, ov = .3;
    const yAt = (h) => d.roofY0 + (h - d.roofEave) / d.pitch;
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
    const SIZE = 8;   // letter height on the ground, feet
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
      if (document.fonts && document.fonts.load) document.fonts.load("400 120px Anton").then(() => { const c2 = paint(t); tex.image = c2; tex.needsUpdate = true; mesh.geometry.dispose(); mesh.geometry = new THREE.PlaneGeometry(SIZE * c2.width / c2.height, SIZE); }).catch(() => {});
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
    const g = new THREE.Group(), st = o.style, uw = o.unit[0] / 12, uh = o.unit[1] / 12, cy = uh / 2;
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
    return g;
  }
  const COL = { mo: 0xf26b1d, ro: 0xe3a51f, unit: 0x3b9bff };
  const PLAN_COL = { ok: 0x22c55e, info: 0x22c55e, warn: 0xf59e0b, error: 0xef4444 };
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
    const flagged = o.status === "error" || o.status === "warn";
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
    const to = new CSS2DObject(td); to.position.set(0, hole.y1 + .9, .3); g.add(to); o.tagObj = to; o.tagEl = td;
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
    const P = PERIM.total, pd = perimAt(startO.at);
    return OPS.filter(o => o.g).map(o => { let d = (perimAt(o.at) - pd + P) % P; if (d < .05 || d > P - .05) d = P + (o === startO ? 0 : .01); return { o, d }; })
      .sort((a, b) => a.d - b.d || a.o.s - b.o.s).map(x => x.o);
  })();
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
  function bigText(o, b, short) {
    const p = [];
    if (b.dw) p.push(short ? `W +${frac(b.dw)}` : `W +${frac(b.dw)} → ${frac(b.dw / 2)} each side`);
    if (b.dh) p.push(short ? `H +${frac(b.dh)}` : `H +${frac(b.dh)} → ${frac(b.dh)} ${o.kind === "window" ? "at the head or sill" : "at the head"}`);
    return p.join(short ? ", " : " · ");
  }
  // ✗ reasons; results saved before reasons existed are read from their note ("not built", "not cut yet"…)
  const NOTE_REASONS = [["not_built", /\bnot\s+(?:yet\s+)?(?:built|cut|framed|done|poured|there|installed|started)\b|\bno\s+(?:opening|framing)\b/i], ["too_small", /\btoo\s+small\b|\bundersized?\b/i], ["too_big", /\btoo\s+(?:big|large|wide|tall)\b|\boversized?\b/i]];
  const reasonsOf = r => {
    const t = (r && r.tags || []).filter(t => REASON_LABEL[t]);
    if (t.length || !r || r.status !== "bad" || !r.note) return t;
    return NOTE_REASONS.filter(([, re]) => re.test(r.note)).map(([k]) => k);
  };
  const siteKey = r => !r || !r.status ? "none" : r.status === "bad" ? "bad" : (r.tags || []).includes("oversize") ? "big" : "ok";
  function decorate() {
    for (const o of OPS) {
      const r = walkState.results[o.id];
      if (o.markBot) o.markBot.material.color.set(SITE_COL[siteKey(r)]);
      if (!o.tagEl) continue; o.tagEl.classList.toggle("w-ok", r?.status === "ok"); o.tagEl.classList.toggle("w-bad", r?.status === "bad");
    }
    root.querySelectorAll(".vf-item").forEach(b => { const r = walkState.results[b.dataset.id]; b.dataset.walk = r ? r.status : ""; });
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

  function flyPieces(grp, show, key) {
    const kids = grp.children; grp.visible = true;
    const from = kids.map(c => show ? c.userData.home.clone().add(c.userData.off) : c.position.clone());
    const to = kids.map(c => show ? c.userData.home.clone() : c.userData.home.clone().add(c.userData.off));
    kids.forEach((c, i) => c.position.copy(from[i]));
    tween(key, show ? 620 : 320, k => { const e = show ? ease.back(k) : ease.in(k); kids.forEach((c, i) => c.position.lerpVectors(from[i], to[i], e)); }, () => { if (!show) grp.visible = false; kids.forEach(c => c.position.copy(c.userData.home)); });
  }
  function applyLayers(changed) {
    for (const o of OPS) {
      if (!o.g) continue; const sel = o === selected;
      for (const [k, grp] of [["ro", o.lum], ["unit", o.un]]) {
        if (sel && changed === k) flyPieces(grp, L[k], o.id + k);
        else { tweens.delete(o.id + k); grp.children.forEach(c => c.userData.home && c.position.copy(c.userData.home)); grp.visible = L[k]; }
      }
      for (const k of ["mo", "ro", "unit"]) if (o.dims[k]) setVis(o.dims[k], sel && L[k]);
      o.marks.forEach((m, j) => m.material.linewidth = (sel && L.mo ? 6 : 5) + (j === 2 ? 1 : 0));
    }
    for (const m of ghostables) m.material = selected ? m.userData.ghost : m.userData.solid;
    $$(".vf-layers button").forEach(b => { b.classList.toggle("on", L[b.dataset.l]); b.disabled = !!selected && ((b.dataset.l === "mo" && !selected.mo) || (b.dataset.l === "ro" && !selected.ro)); });
    panel.querySelectorAll(".vf-row").forEach(r => r.classList.toggle("on", L[r.dataset.l] && !r.disabled));
  }
  function toggle(k) { if (selected && ((k === "mo" && !selected.mo) || (k === "ro" && !selected.ro))) return; L[k] = !L[k]; applyLayers(k); }
  $$(".vf-layers button").forEach(b => on(b, "click", () => toggle(b.dataset.l)));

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
    if (!selected || tab !== "3d") { camera.clearViewOffset(); camera.aspect = w / h; camera.updateProjectionMatrix(); return { VH: h, fw: w, fh: h }; }
    if (w > 820) { const pw = 384; camera.aspect = (w + pw) / h; camera.setViewOffset(w + pw, h, pw, 0, w, h); camera.updateProjectionMatrix(); return { VH: h, fw: w - pw - 24, fh: h - 110 }; }
    // phone: frame the opening between the Supplier bar (top, if shown) and the panel (bottom)
    const tb = supOpen && !supEl.hidden ? supEl.offsetHeight + 8 : 0;
    const ph = panel.offsetHeight + 84, F = h + ph - tb; camera.aspect = w / F; camera.setViewOffset(w, F, 0, ph - tb, w, h); camera.updateProjectionMatrix(); return { VH: F, fw: w - 16, fh: h - ph - tb - 20 };
  }
  function flyTo(pos, target, dur = 850) { const p0 = camera.position.clone(), t0 = controls.target.clone(); tween("cam", dur, k => { const e = ease.io(k); camera.position.lerpVectors(p0, pos, e); controls.target.lerpVectors(t0, target, e); }); }

  function select(o) {
    if (!o || !o.g) return;
    if (walking) { const j = walkOrder.indexOf(o); if (j >= 0) walkGo(j); return; }
    if (tab !== "3d") setTab("3d");
    selected = o; $(".vf-hint").style.opacity = 0;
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
    if (unboxed) {   // wall lies flat, outside face up: look down at it from its foot so it reads the right way round
      D = Math.max(D, 6); flyTo(c.clone().add(new THREE.Vector3(0, D * .96, 0)).add(o.el.outward.clone().multiplyScalar(D * .28)), c); return;
    }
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

  /* ---------------- UNBOXED: every wall knocked flat on the ground, outside face up ----------------
     Each wall swings down and slides out past its own foot line, so it lies outside the house
     with its foot farthest out: standing outside looking in, it reads the same way round as the
     real wall (left stays left). Openings ride on the same pivot as their wall. */
  let unboxed = false, foldK = 0;
  {
    const lineTop = new Map(), key = el => Math.abs(el.dir.x) > .9 ? "h" + el.a[1].toFixed(1) : "v" + el.a[0].toFixed(1);
    for (const el of elements) lineTop.set(key(el), Math.max(lineTop.get(key(el)) || 0, el.maxTop));
    elements.forEach((el, i) => {
      el.foldQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3().crossVectors(UP, el.inward).normalize(), Math.PI / 2);
      el.foldOff = el.outward.clone().multiplyScalar(lineTop.get(key(el)) + 1.5).add(new THREE.Vector3(0, el.t + .03 + (i % 6) * .03, 0));
    });
  }
  const Q0 = new THREE.Quaternion(), UNBOX_LABEL = 30;
  function setFold(k) {
    foldK = k;
    for (const el of elements) for (const pv of [el.wallPivot, el.openPivot]) { if (!pv) continue; pv.quaternion.slerpQuaternions(Q0, el.foldQ, k); pv.position.copy(el.P).addScaledVector(el.foldOff, k); }
    for (const l of elevLabels) if (l.userData.p0) { l.matrix.setPosition(l.userData.p0.clone().addScaledVector(l.userData.n, UNBOX_LABEL * k)); l.matrixWorldNeedsUpdate = true; }
  }
  let unboxCache = null;
  function unboxView() {
    if (!unboxCache) {
      const k = foldK; setFold(1); scene.updateMatrixWorld(); const box = new THREE.Box3().setFromObject(wallGroup); setFold(k); scene.updateMatrixWorld();
      unboxCache = { box, target: box.getCenter(new THREE.Vector3()).setY(0) };
    }
    const { box, target } = unboxCache, pts = [];
    for (const x of [box.min.x, box.max.x]) for (const z of [box.min.z, box.max.z]) pts.push(new THREE.Vector3(x, 0, z));
    const dir = new THREE.Vector3(HOME_DIR.x * .35, 1, HOME_DIR.z * .35).normalize();
    return { pos: fitPos(target, dir, pts, 40), target: target.clone() };
  }
  function setUnboxed(v) {
    if (v === unboxed) return;
    unboxed = v; const btn = $('[data-vf="unbox"]'); if (btn) btn.classList.toggle("on", v);
    root.querySelector(".vf").classList.toggle("unboxed", v);
    const from = foldK, to = v ? 1 : 0;
    const extras = () => { wallGroup.children.forEach(c => { if (c.userData.cheek) c.visible = !unboxed; }); for (const m of ghostables) if (!roofGroup.children.includes(m)) m.visible = !unboxed; };
    if (v) { roofGroup.visible = false; $('[data-vf="roof"]').classList.remove("on"); extras(); }
    tween("fold", 950, k => setFold(from + (to - from) * ease.io(k)), () => { if (!unboxed) { roofGroup.visible = true; $('[data-vf="roof"]').classList.add("on"); extras(); } });
    if (selected) frameOpening(selected); else { const u = v ? unboxView() : { pos: homePos(), target: HOME_T.clone() }; flyTo(u.pos, u.target, 950); }
  }
  // step back along dir from T until every point is on screen
  function fitPos(T, dir, pts, D0) {
    const { w, h } = size(), cam = new THREE.PerspectiveCamera(camera.fov, w / h, 0.1, 3000), v = new THREE.Vector3();
    for (let D = D0; D < 900; D += 3) {
      cam.position.copy(T).addScaledVector(dir, D); cam.lookAt(T); cam.updateMatrixWorld(); cam.updateProjectionMatrix();
      if (pts.every(p => { v.copy(p).project(cam); return Math.abs(v.x) <= 0.94 && Math.abs(v.y) <= 0.9; })) return cam.position.clone();
    }
    return T.clone().addScaledVector(dir, 900);
  }
  function overview() {
    selected = null; Object.assign(L, { mo: true, ro: true, unit: true }); updateView();
    if (size().w > 820 && !supOpen) list.classList.remove("hide");
    applyLayers(null); panel.classList.remove("show");
    OPS.forEach(p => p.tagEl && p.tagEl.classList.remove("sel")); $$(".vf-item").forEach(i => i.classList.remove("sel"));
    if (unboxed) { const u = unboxView(); flyTo(u.pos, u.target); } else flyTo(homePos(), HOME_T.clone());
  }
  // Home view: same angle as always (front-left, above). Landscape screens keep the original
  // distance; a portrait phone backs off until the whole footprint fits across the screen.
  function homePos() {
    const { w, h } = size();
    if (h <= w) return HOME_T.clone().add(HOME_DIR.clone().multiplyScalar(HOME_D));
    // portrait: step back until every footprint corner (ground and eave height) and every side
    // label is inside the screen
    const cam = new THREE.PerspectiveCamera(camera.fov, w / h, 0.1, 2000), v = new THREE.Vector3();
    for (let D = HOME_D; D < 400; D += 3) {
      cam.position.copy(HOME_T).add(HOME_DIR.clone().multiplyScalar(D)); cam.lookAt(HOME_T); cam.updateMatrixWorld(); cam.updateProjectionMatrix();
      if (HOME_PTS.every(p => { v.copy(p).project(cam); return Math.abs(v.x) <= 0.94 && Math.abs(v.y) <= 0.9; })) return cam.position.clone();
    }
    return HOME_T.clone().add(HOME_DIR.clone().multiplyScalar(400));
  }
  const srcLabel = { mfr: "mfr R/O on order", calc: "calc · inside bucks", rule: "rule · unit + ½\"", order: "on order", quote: "on order", plan: "plan size" };
  function sizeRow(k, label, sz, src, off) {
    const dis = !sz;
    return `<button class="vf-row" data-l="${k}" ${dis ? "disabled" : ""}><i></i><span class="l">${label}</span><span class="v">${dis ? "—" : frac(sz[0]) + " × " + frac(sz[1])}</span><span class="f"><span>${dis ? off : ftin(sz[0]) + " × " + ftin(sz[1])}</span><span>${dis ? "" : src}</span></span></button>`;
  }
  function flagsHTML(o) {
    if (!o.flags.length) return `<div class="vf-flags"><div class="vf-flag ok">✓ The plan and the order agree</div></div>`;
    return `<div class="vf-flags">${o.flags.map(f => `<div class="vf-flag ${f.sev}"><b>${f.sev === "error" ? "PLAN ≠ ORDER" : f.sev === "warn" ? "CHECK" : "NOTE"}</b>${esc(f.msg)}</div>`).join("")}</div>`;
  }
  function renderPanel(o) {
    const block = o.struct === "block", ord = o.order, plan = o.plan || {};
    const target = block ? o.mo : o.ro, tLabel = block ? "masonry opening" : "rough opening";
    const saved = walkState.results[o.id] || {};
    panel.innerHTML = `
    <div class="vf-ph"><span class="vf-tag ${o.status}">${esc(o.id)}</span><div><div class="t">${esc(o.name)}</div><div class="s">${esc(o.room)} · ${faceName(o.n)} elevation</div></div><button class="x" aria-label="Close">×</button></div>
    <div class="vf-struct ${o.struct}">${block ? "CMU BLOCK WALL · MASONRY OPENING" : "WOOD FRAME · ROUGH OPENING"}<span>${block ? "8\" CMU · 1½\" PT buck · verify the M.O. in the block" : "Stick framed · no masonry · verify the R.O. between the lumber"}</span></div>
    ${walkState.results[o.id]?.status === "bad" ? walkPanelHTML(o) : ""}
    <div class="vf-rows">
      ${sizeRow("mo", "Masonry", o.mo, srcLabel[o.moSrc] || "", "N/A, stick framed")}
      ${sizeRow("ro", "Rough", o.ro, srcLabel[o.roSrc] || "", "by others")}
      ${sizeRow("unit", "Unit", o.unit, ord ? (ord.unitLabel || "unit") : "plan size", "")}
    </div>
    ${flagsHTML(o)}
    <div class="vf-cmp">
      <div><b>Order</b>${ord ? `${esc(ord.vendor)} · #${esc(ord.quote)} · line ${esc(ord.line)}<br><span>${esc(ord.product)}${ord.tag ? " · tag “" + esc(ord.tag) + "”" : ""}</span>` : "<span>Not on these orders</span>"}</div>
      <div><b>Plan</b>${plan.callout ? esc(plan.callout) : "<span>— not tagged —</span>"} <span>· sheet ${esc(plan.sheet || "—")}</span></div>
    </div>
    <div class="vf-meta">
      ${ord && ord.notes ? `<div><b>Notes</b>${esc(ord.notes)}${ord.egress === true ? " · <i>egress</i>" : ""}${ord.tempered ? " · tempered" : ""}</div>` : ""}
      <div><b>${o.kind === "window" ? (block ? "Sill (MO)" : "Sill (RO)") : "Bottom"}</b>${ftin(((block ? o.rects.mo : o.rects.ro).y0 - (o.base ?? 0)) * 12)} above ${o.base ? "garage " : ""}floor${o.kind === "window" && block ? " · assumed head 8'-2\"" : ""}</div>
    </div>
    ${walkState.results[o.id]?.status === "bad" ? "" : walkPanelHTML(o)}
    <div class="vf-field"><div class="h">Field check · ${tLabel}</div>
      <div class="in"><input class="fw" inputmode="decimal" placeholder="W e.g. ${frac(target[0]).replace('"', "")}" value="${esc(saved.w || "")}"><span>×</span><input class="fh" inputmode="decimal" placeholder="H" value="${esc(saved.h || "")}"></div>
      <div class="res"></div></div>`;
    panel.classList.add("show");
    panel.querySelector(".x").onclick = overview;
    panel.querySelectorAll(".vf-row").forEach(r => r.onclick = () => toggle(r.dataset.l));
    const fw = panel.querySelector(".fw"), fh = panel.querySelector(".fh"), fr = panel.querySelector(".res");
    const upd = () => {
      const prev = walkState.results[o.id] || {};
      if ((prev.w || "") !== fw.value || (prev.h || "") !== fh.value) {
        if (!fw.value && !fh.value && !prev.status) delete walkState.results[o.id];
        else walkState.results[o.id] = { ...prev, w: fw.value, h: fh.value, ts: Date.now() };
        persist(o.id, 900);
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
      ${r && bigOf(o, r) ? `<div class="vf-bigout">Add bucking: ${bigText(o, bigOf(o, r))}</div>${r.note ? `<div class="vf-mute">${esc(r.note)}</div>` : ""}` : ""}
      ${r && r.status === "bad" ? `<div class="vf-reasons sm">${REASONS.map(([k, l]) => `<button data-preason="${k}" class="${reasonsOf(r).includes(k) ? "on" : ""}">${l}</button>`).join("")}</div><textarea class="wnote" rows="2" placeholder="Note">${esc(r.note || "")}</textarea>${r.w || r.h ? `<div class="vf-mute">Measured: ${esc(r.w || "—")} × ${esc(r.h || "—")}</div>` : ""}` : ""}
      <div class="vf-wpbtns"><button data-wp="ok" class="ok">✓ Right</button><button data-wp="bad" class="bad">✗ Not right</button>${r ? `<button data-wp="clear">Clear</button>` : ""}</div>
    </div>`;
  }
  function wirePanelWalk(o) {
    panel.querySelectorAll("[data-wp]").forEach(b => b.onclick = () => {
      const a = b.dataset.wp, prev = walkState.results[o.id] || {};
      if (a === "clear") { if (prev.w || prev.h) walkState.results[o.id] = { w: prev.w, h: prev.h, ts: Date.now() }; else delete walkState.results[o.id]; }
      else walkState.results[o.id] = { ...prev, status: a, mode: prev.mode || walkState.mode, ts: Date.now(), note: a === "ok" ? "" : (prev.note || ""), tags: a === "ok" ? [] : reasonsOf(prev), ...(a === "ok" && (prev.tags || []).includes("oversize") ? { w: "", h: "" } : {}) };
      persist(o.id); decorate(); renderPanel(o); applyLayers(null);
      if (a === "bad") { const t = panel.querySelector(".wnote"); if (t) t.focus(); }
    });
    const t = panel.querySelector(".wnote");
    if (t) t.oninput = () => { walkState.results[o.id].note = t.value; persist(o.id, 700); };
    panel.querySelectorAll("[data-preason]").forEach(b => b.onclick = () => {
      const r = walkState.results[o.id], k = b.dataset.preason, tags = new Set(reasonsOf(r));
      if (tags.has(k)) tags.delete(k); else tags.add(k); r.tags = [...tags]; b.classList.toggle("on", tags.has(k)); persist(o.id); decorate();
    });
  }

  /* ---------------- list ---------------- */
  {
    const grp = [["Doors", o => o.kind === "door"], ["Windows", o => o.kind === "window"]];
    list.innerHTML = grp.filter(([, f]) => OPS.some(f)).map(([h, f]) => `<h4>${h}</h4>` + OPS.filter(f).map(o => {
      const sz = o.struct === "block" ? "MO " + pair(o.mo) : "RO " + pair(o.ro);
      return `<button class="vf-item" data-id="${esc(o.id)}"><i style="background:var(--vf-${o.struct})"></i><b>${esc(o.id)}</b><span>${esc(o.name)}</span>${o.flagCount ? `<u class="${o.status}">!</u>` : ""}<em>${sz}</em></button>`;
    }).join("")).join("");
    list.querySelectorAll(".vf-item").forEach(b => b.onclick = () => select(OPS.find(o => o.id === b.dataset.id)));
  }

  /* ---------------- order sheet ---------------- */
  let orderFilter = "all";
  function fieldStatus(o) {
    const wr = walkState.results[o.id];
    if (wr?.status) { const b = bigOf(o, wr); return wr.status === "ok" ? `<span class="vf-chip ${b ? "big" : "ok"}" title="${b ? esc("Add bucking: " + bigText(o, b)) : ""}">site ✓${b ? " bigger" : ""}</span>` : `<span class="vf-chip error" title="${esc(wr.note || "")}">site ✗${reasonsOf(wr).length ? " " + esc(REASON_LABEL[reasonsOf(wr)[0]].toLowerCase()) : ""}</span>`; }
    const saved = wr || {};
    const target = o.struct === "block" ? o.mo : o.ro; const ds = [[saved.w, target[0]], [saved.h, target[1]]].map(([v, t]) => { const m = parseIn(v); return m == null ? null : Math.abs(m - t); }).filter(d => d != null);
    if (!ds.length) return ""; const worst = Math.max(...ds);
    return worst <= R.fieldOk ? `<span class="vf-chip ok">field ✓</span>` : worst <= R.fieldCheck ? `<span class="vf-chip warn">field check</span>` : `<span class="vf-chip error">field ✗</span>`;
  }
  function renderOrder() {
    const groups = job.orders.map(ord => ({ ord, items: OPS.filter(o => o.order && o.order.vendor === ord.vendor) }));
    const none = OPS.filter(o => !o.order); if (none.length) groups.push({ ord: null, items: none });
    const errs = OPS.filter(o => o.status === "error").length, warns = OPS.filter(o => o.status === "warn").length;
    const pass = (o) => orderFilter === "all" || (orderFilter === "flags" ? o.flagCount > 0 : true);
    const chips = (o) => o.flags.filter(f => f.sev !== "info").map(f => `<span class="vf-chip ${f.sev}" title="${esc(f.msg)}">${esc(f.code.replace("_", " ").toLowerCase())}</span>`).join("") || `<span class="vf-chip ok">match</span>`;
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
        return `<div class="vf-og"><div class="vf-oh">${ord ? `<b>${esc(ord.vendor)}</b><span>Quote #${esc(ord.quote)} · ${esc(ord.dealer)} · ${esc(ord.date)}${ord.leadTime ? " · lead " + esc(ord.leadTime) : ""}</span>${ord.total != null ? `<em>$${ord.total.toLocaleString(undefined, { minimumFractionDigits: 2 })}</em>` : ""}` : `<b>Not on these orders</b><span>On the plan but not on any order sheet.</span>`}</div>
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
        </div>${walkState.results[o.id]?.status === "bad" && walkState.results[o.id].note ? `<div class="vf-tr-msg bad">✗ ${esc(walkState.results[o.id].note)}</div>` : ""}${o.flagCount && orderFilter === "flags" ? `<div class="vf-tr-msg">${o.flags.filter(f => f.sev !== "info").map(f => "• " + esc(f.msg)).join("<br>")}</div>` : ""}`).join("")}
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
    for (const o of OPS) rows.push([o.id, o.room, o.struct, o.order?.vendor, o.order?.quote, o.order?.line, o.order?.product || o.name, o.unit?.[0], o.unit?.[1], o.ro?.[0], o.ro?.[1], o.mo?.[0], o.mo?.[1], o.plan?.callout, o.status, o.flags.map(f => f.msg).join(" | ")]);
    const blob = new Blob([rows.map(r => r.map(q).join(",")).join("\n")], { type: "text/csv" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = job.job.slug + "-openings.csv"; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function setTab(t) {
    tab = t; $$("[data-vf-tab]").forEach(b => b.classList.toggle("on", b.dataset.vfTab === t));
    stage.hidden = t !== "3d"; orderEl.hidden = t !== "order"; $("[data-vf-3dtools]").style.visibility = t === "3d" ? "visible" : "hidden";
    if (t === "order") renderOrder(); else { resize(); }
  }
  $$("[data-vf-tab]").forEach(b => on(b, "click", () => setTab(b.dataset.vfTab)));

  /* ---------------- toolbar ---------------- */
  const toolsEl = $("[data-vf-3dtools]"), moreBtn = $('[data-vf="more"]');
  const setMore = (open) => { toolsEl.classList.toggle("more-open", open); moreBtn.setAttribute("aria-expanded", String(open)); };
  on(root, "click", e => {
    const b = e.target.closest("[data-vf]");
    if (toolsEl.classList.contains("more-open") && (!b || b.dataset.vf !== "more")) setMore(false);   // any other tap closes the menu
    if (!b) return; const a = b.dataset.vf;
    if (a === "more") { setMore(!toolsEl.classList.contains("more-open")); return; }
    if (a === "close") { if (opts.onClose) opts.onClose(); }
    else if (a === "list") {
      const wide = size().w > 820, opening = wide ? list.classList.contains("hide") : !list.classList.contains("show");
      if (opening && supOpen) toggleSup(false, true);
      if (wide) list.classList.toggle("hide", !opening); else list.classList.toggle("show", opening);
    }
    else if (a === "gohome") goHome();
    else if (a === "sun") { if (opts.onSunMode) opts.onSunMode(themeName !== "paper", { select: selected && !walking ? selected.id : null, walk: walking ? walkState.i : null, tab }); }
    else if (a === "home") { if (!unboxed) { roofGroup.visible = true; $('[data-vf="roof"]').classList.add("on"); } overview(); }
    else if (a === "unbox") setUnboxed(!unboxed);
    else if (a === "top") { roofGroup.visible = false; $('[data-vf="roof"]').classList.remove("on"); flyTo(new THREE.Vector3(0, 165, 26), new THREE.Vector3(0, 0, 0)); }
    else if (a === "roof") { roofGroup.visible = !roofGroup.visible; b.classList.toggle("on", roofGroup.visible); }
    else if (a === "tags") { showTags = !showTags; b.classList.toggle("on", showTags); }
    else if (a === "rules") $(".vf-modal").hidden = false;
    else if (a === "walk") openWalkSheet(false);
    else if (a === "share") openShareSheet();
    else if (a === "supplier") toggleSup();
    else if (a === "closeRules") $(".vf-modal").hidden = true;
    else if (a === "key") { const lg = $(".vf-legend"), op = !lg.classList.contains("open"); lg.classList.toggle("open", op); b.setAttribute("aria-expanded", String(op)); }
  });
  on($(".vf-modal"), "click", e => { if (e.target.classList.contains("vf-modal")) e.target.hidden = true; });

  /* ---------------- WALK THE SITE ---------------- */
  const walkEl = $(".vf-walk"), sheetEl = $(".vf-sheet");
  function counts() { let ok = 0, bad = 0; for (const o of walkOrder) { const r = walkState.results[o.id]; if (r?.status === "ok") ok++; else if (r?.status === "bad") bad++; } return { ok, bad, left: walkOrder.length - ok - bad }; }
  // ✗ openings grouped by the first reason picked (in REASONS order), "Other" last
  function badGroups() {
    const g = new Map();
    for (const o of walkOrder) {
      const r = walkState.results[o.id]; if (r?.status !== "bad") continue;
      const k = REASONS.map(x => x[0]).find(t => reasonsOf(r).includes(t)) || "other";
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
      ${big.length ? `<div class="h big">✓ Right, but bigger · add bucking (${big.length})</div>${big.map(o => item(o, "ok", esc(bigText(o, bigOf(o, walkState.results[o.id]))))).join("")}` : ""}
    </div>`;
  }
  function openWalkSheet(complete) {
    const c = counts(), started = c.ok + c.bad > 0, resumeAt = Math.min(walkState.i, walkOrder.length - 1);
    sheetEl.innerHTML = `<div class="vf-scard">
      <div class="vf-shead"><h3>${complete ? (c.left ? "Walk summary" : "Walk complete") : "Walk the site"}</h3><button class="x" data-ws="close" aria-label="Close">×</button></div>
      ${complete ? "" : `<p class="vf-mute">Starts at the opening left of the front door (<b>${esc(walkOrder[0].id)}</b>, left of ${esc(startO.id)}) and goes clockwise around the house. Tap <b class="okc">✓</b> when it measures right, or <b class="badc">✗</b> to mark it and leave a note. Either one moves you to the next opening.</p>
      <div class="vf-h">Verify against</div>
      <div class="vf-wmode">${["mo", "ro", "unit"].map(k => `<button data-wm="${k}" class="${walkState.mode === k ? "on" : ""} ${k}"><i></i><b>${LBL[k]}</b><small>${k === "mo" ? "block opening" : k === "ro" ? "between the lumber" : "window / door size"}</small></button>`).join("")}</div>`}
      <div class="vf-wstats"><div class="ok"><b>${c.ok}</b><span>✓ right</span></div><div class="bad"><b>${c.bad}</b><span>✗ not right</span></div><div><b>${c.left}</b><span>not checked</span></div></div>
      ${issuesHTML()}
      <div class="vf-sbtns">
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
        <p class="vf-mute">Opens straight to Supplier info: the plan-vs-order mismatches and site-walk ✗s, each one tappable.</p>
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

  /* ---------------- SUPPLIER INFO ----------------
     One drop-down for the window / door supplier: every opening where the plan and the
     order disagree (type, count, panels, size) plus anything the site walk marked ✗.
     Grouped by vendor; tap one to fly to it. Matching tags light up in 3D. */
  const supEl = $(".vf-sup");
  let supOpen = false, supExpanded = true;
  const sizeTxt = (a) => `${ftin(a[0])} × ${ftin(a[1])}`;
  function supReasons(o) {
    const out = [], ord = o.order, plan = o.plan || {};
    for (const f of o.flags) {
      if (f.code === "TYPE") out.push(`Plan: <b>${esc(TYPE_LABEL[plan.type] || plan.type)}</b>${plan.callout ? ` (${esc(plan.callout)})` : ""} · Order: <b>${esc(TYPE_LABEL[ord.type] || ord.type)}</b>`);
      else if (f.code === "COUNT") { const have = ord.type === "FRENCH" ? (ord.panels || ord.units) : ord.units; out.push(`Plan shows <b>${plan.count}</b> · Order has <b>${have}</b>`); }
      else if (f.code === "PANELS") out.push(`Plan: <b>${plan.panels}-panel</b> · Order: <b>${ord.panels}-panel</b>`);
      else if (f.code === "SIZE") {
        const dw = ord.unit[0] - plan.size[0], dh = ord.unit[1] - plan.size[1];
        const d = [dw ? (dw > 0 ? "+" : "−") + frac(Math.abs(dw)) + " W" : "", dh ? (dh > 0 ? "+" : "−") + frac(Math.abs(dh)) + " H" : ""].filter(Boolean).join(", ");
        out.push(`Size: plan <b>${sizeTxt(plan.size)}</b> · order <b>${sizeTxt(ord.unit)}</b> <span class="d">${d}</span>`);
      }
      else if (f.code === "NOT_ORDERED") out.push(`<b>Not on any order</b>`);
    }
    return out;
  }
  function siteLine(o) {
    const r = walkState.results[o.id], more = reasonsOf(r).slice(1).map(t => REASON_LABEL[t]);
    const m = r.w || r.h ? ` · measured <b>${esc(r.w || "—")} × ${esc(r.h || "—")}</b>` : "";
    return `${esc([...more, r.note].filter(Boolean).join(" · ") || "No note")}${m}${r.mode ? ` <span class="d">(${LBL[r.mode] || r.mode})</span>` : ""}`;
  }
  const ALL_OPS = () => walkOrder.concat(OPS.filter(o => !walkOrder.includes(o)));
  function supItems() { return ALL_OPS().map(o => ({ o, why: supReasons(o), bad: walkState.results[o.id]?.status === "bad" })).filter(x => x.why.length || x.bad); }
  function renderSup() {
    const items = supItems(), ids = new Set(items.map(x => x.o.id));
    const badge = $("[data-sup-badge]"); if (badge) { badge.hidden = !items.length; badge.textContent = items.length; }
    for (const o of OPS) if (o.tagEl) o.tagEl.classList.toggle("sup", ids.has(o.id));
    root.querySelector(".vf").classList.toggle("sup-on", supOpen);
    if (!supOpen) { supEl.hidden = true; return; }
    const groups = new Map();
    for (const it of items) { if (!it.why.length) continue; const v = it.o.order ? it.o.order.vendor : "Not on an order"; if (!groups.has(v)) groups.set(v, []); groups.get(v).push(it); }
    const site = badGroups(), vendorOf = o => o.order ? esc(o.order.vendor) : "";
    const supBtn = (o, lines, cls = "error") => `<button class="vf-sup-item${selected === o ? " sel" : ""}" data-sup-id="${esc(o.id)}"><b class="vf-tag sm ${cls}">${esc(o.id)}</b><span><strong>${esc(o.room || o.name)}</strong>${lines}</span><i>›</i></button>`;
    supEl.innerHTML = `<button class="vf-sup-head" data-sup="toggle" aria-expanded="${supExpanded}"><b>Supplier info</b><span>${items.length ? `${items.length} to review` : "Nothing to review"}</span><i>▾</i></button>
      <div class="vf-sup-body">
        <p class="vf-mute">${items.length ? "Where the plan and the order don't match, plus anything marked wrong on the site walk. Tap one to go to it." : "The plan and the orders match, and nothing was marked wrong on the site walk."}</p>
        ${site.length ? `<div class="vf-sup-sec">Site walk</div>${site.map(([, label, list]) => `<h4>✗ ${esc(label)} <span>${list.length}</span></h4>${list.map(o => supBtn(o, `${vendorOf(o) ? `<small>${vendorOf(o)}${o.order.quote ? ` · quote ${esc(o.order.quote)}` : ""}</small>` : ""}<em>${siteLine(o)}</em>`)).join("")}`).join("")}` : ""}
        ${groups.size ? `${site.length ? `<div class="vf-sup-sec">Plan vs order</div>` : ""}${[...groups].map(([v, list]) => `<h4>${esc(v)} <span>${list.length}</span></h4>${list.map(({ o, why }) => supBtn(o, `${o.order && o.order.quote ? `<small>Quote ${esc(o.order.quote)}${o.order.line ? ` · line ${esc(o.order.line)}` : ""}</small>` : ""}${why.map(w => `<em>${w}</em>`).join("")}`)).join("")}`).join("")}` : ""}
        <div class="vf-sup-foot"><button data-sup="close">Close</button></div>
      </div>`;
    supEl.classList.toggle("open", supExpanded);
    supEl.hidden = false;
  }
  function toggleSup(force, keepList) {
    supOpen = force === undefined ? !supOpen : force; supExpanded = true;
    if (supOpen) { if (size().w > 820) list.classList.add("hide"); else list.classList.remove("show"); }
    else if (!keepList && size().w > 820 && !selected && !walking) list.classList.remove("hide");   // desktop: the list comes back where it was
    const btn = $('[data-vf="supplier"]'); if (btn) btn.classList.toggle("on", supOpen);
    renderSup();
  }
  on(supEl, "click", e => {
    const it = e.target.closest("[data-sup-id]");
    if (it) { const o = OPS.find(x => x.id === it.dataset.supId); supExpanded = false; renderSup(); select(o); renderSup(); return; }
    const b = e.target.closest("[data-sup]"); if (!b) return;
    if (b.dataset.sup === "toggle") { supExpanded = !supExpanded; renderSup(); }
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
    if (!unboxed) { roofGroup.visible = true; $('[data-vf="roof"]').classList.add("on"); }
    overview();
  }

  function startWalk(i) {
    if (supOpen) toggleSup(false);
    if (unboxed) { unboxed = false; root.querySelector(".vf").classList.remove("unboxed"); $('[data-vf="unbox"]').classList.remove("on"); tweens.delete("fold"); setFold(0); wallGroup.children.forEach(c => { if (c.userData.cheek) c.visible = true; }); for (const m of ghostables) m.visible = true; scene.updateMatrixWorld(); }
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
    const flag = o.flags.find(f => f.sev !== "info");
    walkEl.innerHTML = `<div class="vf-wcard">
      <div class="vf-wprog">${walkOrder.map((p, j) => { const s = walkState.results[p.id]?.status || ""; return `<i class="${j === i ? "cur " : ""}${s}" data-wj="${j}"></i>`; }).join("")}</div>
      <div class="vf-wtop"><span class="vf-tag ${o.status}">${esc(o.id)}</span><div class="vf-wname"><b>${esc(o.name)}</b><small>${esc(o.room)} · ${faceName(o.n)} · ${o.struct === "block" ? "CMU" : "wood frame"}</small></div><span class="vf-wcount">${i + 1}<small>/${walkOrder.length}</small></span><button data-w="end" class="vf-wend" aria-label="End walk">End</button></div>
      <div class="vf-wsize ${mode}"><div><small>${LBL[mode]} width</small><b>${frac(sz[0])}</b></div><div><small>${LBL[mode]} height</small><b>${frac(sz[1])}</b></div></div>
      <div class="vf-wsub">${swapped}${others}</div>
      ${flag ? `<div class="vf-wflag ${flag.sev}">⚠ ${esc(flag.msg)}</div>` : ""}
      ${r ? `<div class="vf-wres ${r.status}">${r.status === "ok" ? (bigOf(o, r) ? `✓ Right, bigger: ${bigText(o, bigOf(o, r), true)}` : "✓ Already verified") : `✗ ${reasonsOf(r).map(t => REASON_LABEL[t]).join(", ") || "Marked not right"}`}${r.note ? ": " + esc(r.note) : ""}</div>` : ""}
      ${mode !== "unit" ? `<button data-w="big" class="vf-wbig">✓ Right, but bigger…</button>` : ""}
      </div><div class="vf-wbar">
      <div class="vf-wbtns"><button data-w="prev" class="nav" aria-label="Previous opening">‹</button><button data-w="bad" class="bad" aria-label="Not right">✗</button><button data-w="ok" class="ok" aria-label="Right, next">✓</button><button data-w="next" class="nav" aria-label="Skip to next">›</button></div>
      <div class="vf-wfoot"><span>Clockwise · ${LBL[walkState.mode]}</span><button data-w="end">End walk</button></div></div>`;
  }
  function renderNote(o) {
    const r = walkState.results[o.id] || {};
    walkEl.innerHTML = `<div class="vf-wcard note">
      <div class="vf-wtop"><span class="vf-tag error">${esc(o.id)}</span><div class="vf-wname"><b>✗ What's wrong?</b><small>${esc(o.name)} · should be ${LBL[modeFor(o, walkState.mode)]} ${pair(sizeOf(o, modeFor(o, walkState.mode)))}</small></div></div>
      <div class="vf-reasons">${REASONS.map(([k, l]) => `<button data-reason="${k}" class="${reasonsOf(r).includes(k) ? "on" : ""}">${l}</button>`).join("")}</div>
      <textarea class="vf-wnote" rows="2" placeholder="Note (optional), e.g. 2nd floor not framed yet">${esc(r.status === "bad" ? r.note || "" : "")}</textarea>
      <div class="vf-win"><input class="mw" inputmode="decimal" placeholder="Measured W (optional)" value="${esc(r.w || "")}"><input class="mh" inputmode="decimal" placeholder="Measured H" value="${esc(r.h || "")}"></div>
      <div class="vf-wbtns two"><button data-w="cancel" class="nav">Cancel</button><button data-w="savebad" class="bad">Save ✗ &amp; next ›</button></div></div>`;
    setTimeout(() => { const t = walkEl.querySelector("textarea"); if (t) t.focus(); }, 50);
    updateView();
  }
  function renderBig(o) {
    const r = walkState.results[o.id] || {}, mode = modeFor(o, walkState.mode), sz = sizeOf(o, mode), b = bigOf(o, r) || { dw: 0, dh: 0 };
    const chips = (k, cur) => BIG_STEPS.map(v => `<button data-big-${k}="${v}" class="${Math.abs(cur - v) < 1e-6 ? "on" : ""}">${v ? "+" + frac(v) : "Same"}</button>`).join("");
    walkEl.innerHTML = `<div class="vf-wcard note big">
      <div class="vf-wtop"><span class="vf-tag ok">${esc(o.id)}</span><div class="vf-wname"><b>✓ Right, but bigger</b><small>${esc(o.name)} · ${LBL[mode]} should be ${pair(sz)}</small></div></div>
      <div class="vf-bigrow"><small>Width bigger by</small><div class="vf-bigchips">${chips("w", b.dw)}</div></div>
      <div class="vf-bigrow"><small>Height bigger by</small><div class="vf-bigchips">${chips("h", b.dh)}</div></div>
      <div class="vf-bigout"></div>
      <textarea class="vf-wnote" rows="1" placeholder="Note (optional)">${esc(r.status === "ok" ? r.note || "" : "")}</textarea>
      <p class="vf-mute vf-bighint">More than 1½"? Go back and mark it ✗ Too big.</p>
      <div class="vf-wbtns two"><button data-w="cancel" class="nav">Cancel</button><button data-w="savebig" class="ok">Save ✓ &amp; next ›</button></div></div>`;
    const out = () => {
      const dw = +walkEl.querySelector("[data-big-w].on")?.dataset.bigW || 0, dh = +walkEl.querySelector("[data-big-h].on")?.dataset.bigH || 0;
      walkEl.querySelector(".vf-bigout").innerHTML = dw || dh ? `Add bucking: ${bigText(o, { dw, dh })}` : "Pick how much bigger it measured.";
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
    const hit = ray.intersectObjects(roofGroup.visible ? [...hitboxes, wallGroup, roofGroup] : [...hitboxes, wallGroup], true)[0];
    if (hit && hit.object.userData.o) select(hit.object.userData.o);
  });
  on(renderer.domElement, "pointermove", e => { toPtr(e); ray.setFromCamera(ptr, camera); renderer.domElement.style.cursor = ray.intersectObjects(hitboxes, false)[0] ? "pointer" : ""; });
  on(window, "keydown", e => {
    if (e.key !== "Escape") return;
    if (!sheetEl.hidden) sheetEl.hidden = true; else if (walking) endWalk(false); else if (supOpen && supExpanded && !selected) toggleSup(false); else if (selected) overview();
  });

  /* ---------------- resize / loop ---------------- */
  function resize() {
    const { w, h } = size(); renderer.setSize(w, h); labelR.setSize(w, h);
    lineMats.forEach(m => m.resolution.set(w, h)); updateView();
  }
  const ro = new ResizeObserver(resize); ro.observe(stage); disposers.push(() => ro.disconnect());
  resize();
  // phones: tags start off (they crowd a small screen); the Tags toggle in More turns them on
  if (size().w <= 820) { showTags = false; $('[data-vf="tags"]').classList.remove("on"); }
  camera.position.copy(homePos()); controls.target.copy(HOME_T);
  applyLayers(null); decorate();
  const nWorld = new THREE.Vector3(), qWorld = new THREE.Quaternion(), tmp = new THREE.Vector3(), tmp2 = new THREE.Vector3(), occl = new THREE.Raycaster(); let frame = 0;
  renderer.setAnimationLoop(now => {
    if (tab !== "3d") return;
    for (const [k, t] of tweens) { const p = Math.min(1, (now - t.t0) / t.dur); t.fn(p); if (p >= 1) { tweens.delete(k); t.done && t.done(); } }
    controls.update(); frame++;
    const near = Math.min(2, Math.max(.1, camera.position.distanceTo(controls.target) * .015));
    if (Math.abs(near - camera.near) > .02) { camera.near = near; camera.updateProjectionMatrix(); }
    for (const o of OPS) {
      if (!o.tagObj) continue;
      o.g.getWorldPosition(tmp); const facing = camera.position.clone().sub(tmp).dot(foldK ? nWorld.set(0, 0, 1).applyQuaternion(o.g.getWorldQuaternion(qWorld)) : o.n) > 0;
      if (frame % 12 === 0 && facing && !selected) { o.tagObj.getWorldPosition(tmp2); const dir = tmp2.clone().sub(camera.position), dist = dir.length(); occl.set(camera.position, dir.normalize()); occl.far = dist - .6; o.occluded = occl.intersectObjects(roofGroup.visible ? [wallGroup, roofGroup] : [wallGroup], true).length > 0; }
      o.tagObj.visible = facing && (showTags || (supOpen && o.tagEl.classList.contains("sup"))) && !selected && !o.occluded;
    }
    elevLabels.forEach(l => l.visible = !selected);
    renderer.render(scene, camera); labelR.render(scene, camera);
  });
  $(".vf-loading").remove();
  setTimeout(() => { const h = root.querySelector(".vf-hint"); if (h) h.style.opacity = 0; }, 6000);
  if (opts.initialTab === "order") setTab("order");
  renderSup();
  if (opts.initialView === "supplier") toggleSup(true);
  // reopened after switching Sun mode: put the user back where they were
  if (opts.resume) {
    const r = opts.resume;
    if (r.tab === "order") setTab("order");
    else if (r.walk != null) startWalk(r.walk);
    else if (r.select) { const o = OPS.find(x => x.id === r.select); if (o) select(o); }
  }

  return {
    job, walkOrder: () => walkOrder.map(o => o.id), startWalk,
    applyRemote(id, rec) { if (rec) walkState.results[id] = rec; else delete walkState.results[id]; decorate(); if (tab === "order") renderOrder(); }, select: (id) => select(OPS.find(o => o.id === id)), overview, setTab, showSupplier: () => toggleSup(true),
    destroy() {
      renderer.setAnimationLoop(null); disposers.forEach(f => { try { f(); } catch (_) {} });
      scene.traverse(o => { if (o.geometry) o.geometry.dispose(); const m = o.material; if (m) (Array.isArray(m) ? m : [m]).forEach(x => { x.map && x.map.dispose(); x.dispose(); }); });
      renderer.dispose(); root.innerHTML = "";
    }
  };
}
