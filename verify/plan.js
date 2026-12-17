// Floor plan overlay. A plan PDF page is lined up with the model by matching
// the traced walls (feet) to the drawn lines, then cropped to the house and
// stored as a grey image with its placement in plan feet: {src,x,y,w,h}.

const PX_PER_FT = 20;          // stored resolution
const MAX_BYTES = 650000;      // stays well inside the 1 MB job limit

// Distance (in cells) from each cell to the nearest dark pixel.
function distField(canvas, k) {
  const W = Math.floor(canvas.width / k), H = Math.floor(canvas.height / k);
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(canvas, 0, 0, W, H);
  const px = g.getImageData(0, 0, W, H).data, d = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) d[i] = .3 * px[i * 4] + .59 * px[i * 4 + 1] + .11 * px[i * 4 + 2] < 140 ? 0 : 1e6;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x; let v = d[i];
    if (x) v = Math.min(v, d[i - 1] + 1); if (y) v = Math.min(v, d[i - W] + 1);
    if (x && y) v = Math.min(v, d[i - W - 1] + 1.41); if (y && x < W - 1) v = Math.min(v, d[i - W + 1] + 1.41);
    d[i] = v;
  }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
    const i = y * W + x; let v = d[i];
    if (x < W - 1) v = Math.min(v, d[i + 1] + 1); if (y < H - 1) v = Math.min(v, d[i + W] + 1);
    if (x < W - 1 && y < H - 1) v = Math.min(v, d[i + W + 1] + 1.41); if (y < H - 1 && x) v = Math.min(v, d[i + W - 1] + 1.41);
    d[i] = v;
  }
  return { d, W, H, k };
}
function samples(segs, step) {
  const p = [];
  for (const [x, y, u, v] of segs) {
    const n = Math.max(1, Math.round(Math.hypot(u - x, v - y) / step));
    for (let i = 0; i <= n; i++) p.push([x + (u - x) * i / n, y + (v - y) * i / n]);
  }
  return p;
}
function cost(F, pts, s, ox, oy, cap) {
  let t = 0;
  for (const [x, y] of pts) {
    const X = Math.round((x * s + ox) / F.k), Y = Math.round((y * s + oy) / F.k);
    t += X < 0 || Y < 0 || X >= F.W || Y >= F.H ? cap : Math.min(cap, F.d[Y * F.W + X]);
  }
  return t / pts.length;
}
// Quarter turns applied to plan feet before scaling: R(x,y) = (a x + b y, c x + d y).
const ROT = [[1, 0, 0, 1], [0, -1, 1, 0], [-1, 0, 0, -1], [0, 1, -1, 0]];
const turn = (segs, q) => { const [a, b, c, d] = ROT[q]; return segs.map(([x, y, u, v]) => [a * x + b * y, c * x + d * y, a * u + b * v, c * u + d * v]); };
// Best page_px = R(feet) * s + (ox, oy) over the given scales and turns.
// ratio compares the best fit with an average placement on the same page, so
// pages that are dense everywhere (notes, tables) can't pass as a match.
export function align(canvas, segs, scales, turns = [0, 1, 2, 3]) {
  const Fc = distField(canvas, 6);
  let best = { c: 1e9 }, sum = 0, n = 0;
  for (const q of turns) {
    const coarse = samples(turn(segs, q), 3);
    const xs = coarse.map(p => p[0]), ys = coarse.map(p => p[1]);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    for (const s0 of scales) for (let s = s0 * .96; s <= s0 * 1.04 + 1e-9; s += s0 * .02) {
      if ((x1 - x0) * s > canvas.width || (y1 - y0) * s > canvas.height) continue;
      for (let ox = -x0 * s; ox <= canvas.width - x1 * s; ox += 12) for (let oy = -y0 * s; oy <= canvas.height - y1 * s; oy += 12) {
        const c = cost(Fc, coarse, s, ox, oy, 5); sum += c; n++;
        if (c < best.c) best = { c, s, ox, oy, q, s0 };
      }
    }
  }
  if (!n) return null;
  const ratio = best.c / (sum / n);
  const pts = samples(turn(segs, best.q), .75), F = distField(canvas, 1);
  let b = { ...best, c: cost(F, pts, best.s, best.ox, best.oy, 24) };
  for (const step of [8, 4, 2, 1, .5]) {
    for (let moved = true; moved;) {
      moved = false;
      for (const [ds, dx, dy] of [[step * b.s0 / 1500, 0, 0], [-step * b.s0 / 1500, 0, 0], [0, step, 0], [0, -step, 0], [0, 0, step], [0, 0, -step]]) {
        const c = cost(F, pts, b.s + ds, b.ox + dx, b.oy + dy, 24);
        if (c < b.c - 1e-6) { b = { ...b, c, s: b.s + ds, ox: b.ox + dx, oy: b.oy + dy }; moved = true; }
      }
    }
  }
  // share of wall points sitting on a drawn line (within 2 px)
  let on = 0;
  for (const [x, y] of pts) { const X = Math.round(x * b.s + b.ox), Y = Math.round(y * b.s + b.oy); if (X >= 0 && Y >= 0 && X < F.W && Y < F.H && F.d[Y * F.W + X] <= 2) on++; }
  return { ...b, ratio, hit: on / pts.length };
}

export function modelSegments(M) {
  const o = M.outline || [];
  return [...(M.interior?.walls || []), ...o.map((p, i) => [p[0], p[1], o[(i + 1) % o.length][0], o[(i + 1) % o.length][1]])];
}
// Area to keep: the house, porches and columns, plus a small margin.
export function planBounds(M, margin = 4) {
  const xs = [], ys = [];
  for (const p of M.outline || []) { xs.push(p[0]); ys.push(p[1]); }
  for (const w of M.interior?.walls || []) { xs.push(w[0], w[2]); ys.push(w[1], w[3]); }
  for (const c of M.columns || []) { xs.push(c.at[0]); ys.push(c.at[1]); }
  return { x0: Math.min(...xs) - margin, y0: Math.min(...ys) - margin, x1: Math.max(...xs) + margin, y1: Math.max(...ys) + margin };
}
// "Scale: 1/4" = 1'-0"" → PDF points per foot.
export function scalesIn(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/(\d+(?:\s*\d+)?)\s*\/\s*(\d+)\s*(?:"|''|”|in\.?)?\s*=\s*1\s*(?:'|’|ft)/gi)) {
    const [a, b] = [m[1].trim(), m[2]];
    const whole = a.includes(" ") ? a.split(/\s+/) : null;
    const inch = whole ? Number(whole[0]) + Number(whole[1]) / Number(b) : Number(a) / Number(b);
    if (inch > 0 && inch <= 3) out.add(72 * inch);
  }
  for (const m of String(text).matchAll(/\b(\d(?:\.\d+)?)\s*(?:"|''|”)\s*=\s*1\s*(?:'|’)/g)) { const v = Number(m[1]); if (v > 0 && v <= 3) out.add(72 * v); }
  return [...out];
}

function encode(canvas) {
  for (const [type, q] of [["image/webp", .82], ["image/webp", .7], ["image/jpeg", .82], ["image/jpeg", .7], ["image/jpeg", .55]]) {
    const url = canvas.toDataURL(type, q);
    if (url.startsWith("data:" + type) && url.length * .75 < MAX_BYTES) return url;
  }
  return null;
}

// Common architectural scales in PDF points per foot, for drawings with no scale text.
const USUAL = [6, 9, 12, 13.5, 18, 24];
// Real floor plans put >80% of wall points on a drawn line with ~1.2 px average miss;
// dense notes or schedule pages manage ~75% at ~1.8 px or worse.
const score = f => f.c / f.hit;
const good = f => !!f && f.hit > .78 && score(f) < 2;

// Find the floor plan page in a PDF, line it up and crop it.
export async function planFromPdf(pdfjs, file, M, progress = () => {}) {
  const segs = modelSegments(M);
  if (segs.length < 8) throw new Error("This model has no walls to line a plan up with.");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const code = String(M.interior?.sheet || "").split(/[\s·]/)[0];
  const codeRe = code && /^[A-Z]{1,3}-?\d/i.test(code) ? new RegExp("(^|\\s)" + code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![.\\d])", "i") : null;
  const pages = [];
  for (let n = 1; n <= Math.min(doc.numPages, 30); n++) {
    const page = await doc.getPage(n), text = (await page.getTextContent()).items.map(i => i.str).join(" ");
    const scales = scalesIn(text);
    pages.push({ n, page, scales: scales.length ? scales : USUAL, text: !!text.trim(), plan: /floor\s*plan/i.test(text), sheet: !!codeRe?.test(text) });
  }
  // Pages that name the sheet or say "floor plan" first; scanned pages after that.
  pages.sort((a, b) => (b.sheet - a.sheet) || (b.plan - a.plan) || (a.text - b.text) || a.n - b.n);
  let best = null;
  for (const [i, p] of pages.entries()) {
    progress(`Checking page ${p.n} (${i + 1} of ${pages.length})…`);
    await new Promise(r => setTimeout(r, 0));
    const v = p.page.getViewport({ scale: 1 }), c = document.createElement("canvas");
    c.width = Math.round(v.width); c.height = Math.round(v.height);
    const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
    await p.page.render({ canvasContext: g, viewport: v }).promise;
    const fit = align(c, segs, p.scales);
    if (fit && (!best || score(fit) < score(best))) best = { ...fit, p };
    if (good(best) && score(best) < 1.6) break;
  }
  if (!good(best)) throw new Error("The plan's walls didn't line up with this model. Check that the PDF is this job's floor plan.");
  progress("Saving plan…");
  const B = planBounds(M), r = PX_PER_FT / best.s;
  const v = best.p.page.getViewport({ scale: r }), full = document.createElement("canvas");
  full.width = Math.round(v.width); full.height = Math.round(v.height);
  const fg = full.getContext("2d"); fg.fillStyle = "#fff"; fg.fillRect(0, 0, full.width, full.height);
  await best.p.page.render({ canvasContext: fg, viewport: v }).promise;
  // page_r = r * (s * R(p) + o) and dest = ppf * (p - B0), so dest = k * R^T * page_r + t
  const [a, b, c2, d] = ROT[best.q], inv = [a, c2, b, d];
  const ro = [(inv[0] * best.ox + inv[1] * best.oy) / best.s, (inv[2] * best.ox + inv[3] * best.oy) / best.s];
  let out = null;
  for (const ppf of [PX_PER_FT, 16, 13]) {
    const k = ppf / PX_PER_FT, w = Math.round((B.x1 - B.x0) * ppf), h = Math.round((B.y1 - B.y0) * ppf);
    const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
    const g = cv.getContext("2d", { willReadFrequently: true }); g.fillStyle = "#fff"; g.fillRect(0, 0, w, h);
    g.setTransform(k * inv[0], k * inv[2], k * inv[1], k * inv[3], -ppf * (ro[0] + B.x0), -ppf * (ro[1] + B.y0));
    g.drawImage(full, 0, 0); g.setTransform(1, 0, 0, 1, 0, 0);
    const img = g.getImageData(0, 0, w, h), px = img.data;
    for (let i = 0; i < px.length; i += 4) { const l = .3 * px[i] + .59 * px[i + 1] + .11 * px[i + 2]; px[i] = px[i + 1] = px[i + 2] = l; }
    g.putImageData(img, 0, 0);
    out = encode(cv); if (out) break;
  }
  if (!out) throw new Error("This plan page is too detailed to store. Try a simpler floor plan sheet.");
  return { src: out, x: +B.x0.toFixed(3), y: +B.y0.toFixed(3), w: +(B.x1 - B.x0).toFixed(3), h: +(B.y1 - B.y0).toFixed(3), page: best.p.n, turn: best.q * 90, fit: +best.c.toFixed(2) };
}

// Turn the white paper transparent and the lines one soft ink colour.
export function keyPlan(img, ink = [45, 58, 72], strength = .82) {
  const c = document.createElement("canvas"); c.width = img.naturalWidth || img.width; c.height = img.naturalHeight || img.height;
  const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0);
  const data = g.getImageData(0, 0, c.width, c.height), d = data.data;
  for (let i = 0; i < d.length; i += 4) {
    const l = (.3 * d[i] + .59 * d[i + 1] + .11 * d[i + 2]) / 255;
    const a = Math.max(0, Math.min(1, (.88 - l) / .5));
    d[i] = ink[0]; d[i + 1] = ink[1]; d[i + 2] = ink[2]; d[i + 3] = Math.round(a * strength * 255);
  }
  g.putImageData(data, 0, 0);
  return c;
}
