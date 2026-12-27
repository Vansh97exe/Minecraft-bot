// src/sonar-captcha.js
// Pure-JavaScript OCR for Sonar's map CAPTCHA (Minecraft 1.21.4, Sonar 2.1.x).
//
// The map is a 128x128 palette image rendered with Sonar's
// StandardCaptchaGenerator: a 4-stop reflected radial gradient painted through
// text glyphs (Kingthings Trypewriter 2 at size 25), optional outline, noise and
// curves. Detection is generative instead of binary thresholding: for every
// radius the local chromaticity of the gradient is estimated from the image,
// each pixel gets a log-likelihood ratio for "glyph fill" versus "gray
// background", and glyph templates are scored by summed evidence over their
// union mask. The top distinct candidate strings are returned for Sonar's
// sequential chat attempts.
//
// No Java, native module or external service is used at runtime. The bundled
// assets/captcha/glyphs.json file contains the precomputed outline commands and
// metrics for the CAPTCHA font; palette.json contains Sonar's map palette.

'use strict';

const fs = require('fs');
const path = require('path');

const W = 128;
const H = 128;
const CAPTCHA_LENGTH = W * H;
const MAX_ANSWERS = 4;
const ASSET_DIR = path.join(__dirname, '..', 'assets', 'captcha');

const GLYPH_DATA = JSON.parse(fs.readFileSync(path.join(ASSET_DIR, 'glyphs.json'), 'utf8'));
const PALETTE = JSON.parse(fs.readFileSync(path.join(ASSET_DIR, 'palette.json'), 'utf8'));
const RGB = PALETTE.map((n) => {
  const u = Number(n) >>> 0;
  return [(u >> 16) & 255, (u >> 8) & 255, u & 255];
});
const ALPHABET = GLYPH_DATA.alphabet;
const GLYPHS = GLYPH_DATA.glyphs;

// Tuned against synthetic CAPTCHAs from Sonar's own renderer. The defaults live
// here so the gate behaves the same on every machine.
const DEFAULTS = Object.freeze({
  smR: 1,
  sigma2: 80,
  maxLLR: 8,
  beamWidth: 24,
  yStep: 1,
  binSize: 2,
  selThr: 22,
  minBin: 4,
  topFrac: 0.5,
  magQ: 0.75,
  seedCount: 12,
  localSeeds: 4,
  charBudget: 8,
});

// ---- Font glyph rasterization -------------------------------------------

// Convert opentype-style commands to transformed contours. Each contour is a
// separate polyline so holes in glyphs (o, e, a, ...) are never bridged.
function transformCommands(commands, s, shear) {
  const contours = [];
  let out = null;
  const tx = (x, y) => [s * (x + shear * y), s * (y + shear * x)];
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  for (const c of commands) {
    if (c.type === 'M') {
      [cx, cy] = tx(c.x, c.y);
      sx = cx;
      sy = cy;
      out = [[cx, cy]];
      contours.push(out);
    } else if (c.type === 'L') {
      [cx, cy] = tx(c.x, c.y);
      out.push([cx, cy]);
    } else if (c.type === 'Q') {
      const [qx, qy] = tx(c.x1, c.y1);
      const [ex, ey] = tx(c.x, c.y);
      for (let i = 1; i <= 6; i++) {
        const t = i / 6;
        const mt = 1 - t;
        out.push([mt * mt * cx + 2 * mt * t * qx + t * t * ex, mt * mt * cy + 2 * mt * t * qy + t * t * ey]);
      }
      cx = ex;
      cy = ey;
    } else if (c.type === 'C') {
      const [x1, y1] = tx(c.x1, c.y1);
      const [x2, y2] = tx(c.x2, c.y2);
      const [ex, ey] = tx(c.x, c.y);
      for (let i = 1; i <= 8; i++) {
        const t = i / 8;
        const mt = 1 - t;
        out.push([
          mt * mt * mt * cx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * ex,
          mt * mt * mt * cy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * ey,
        ]);
      }
      cx = ex;
      cy = ey;
    } else if (c.type === 'Z') {
      out.push([sx, sy]);
      cx = sx;
      cy = sy;
    }
  }
  return contours;
}

function rasterizeGlyph(ch, s, shear, SS = 3) {
  const contours = transformCommands(GLYPHS[ch].commands, s, shear);
  const edges = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const poly of contours) {
    const n = poly.length;
    for (let i = 0; i < n; i++) {
      const [x1, y1] = poly[i];
      const [x2, y2] = poly[(i + 1) % n];
      if (y1 !== y2) edges.push({ x1, y1, x2, y2, dir: y2 > y1 ? 1 : -1 });
      if (x1 < minX) minX = x1;
      if (x2 < minX) minX = x2;
      if (x1 > maxX) maxX = x1;
      if (x2 > maxX) maxX = x2;
      if (y1 < minY) minY = y1;
      if (y2 < minY) minY = y2;
      if (y1 > maxY) maxY = y1;
      if (y2 > maxY) maxY = y2;
    }
  }
  const px0 = Math.floor(minX) - 1;
  const px1 = Math.ceil(maxX) + 1;
  const py0 = Math.floor(minY) - 1;
  const py1 = Math.ceil(maxY) + 1;
  const w = px1 - px0 + 1;
  const h = py1 - py0 + 1;
  const cov = new Float32Array(w * h);
  for (let py = py0; py <= py1; py++) {
    for (let sy = 0; sy < SS; sy++) {
      const yc = py + (sy + 0.5) / SS;
      const xs = [];
      for (const e of edges) {
        const ymin = e.y1 < e.y2 ? e.y1 : e.y2;
        const ymax = e.y1 < e.y2 ? e.y2 : e.y1;
        if (yc >= ymin && yc < ymax) xs.push([e.x1 + ((yc - e.y1) / (e.y2 - e.y1)) * (e.x2 - e.x1), e.dir]);
      }
      if (!xs.length) continue;
      xs.sort((a, b) => a[0] - b[0]);
      let wind = 0;
      for (let i = 0; i < xs.length - 1; i++) {
        wind += xs[i][1];
        if (wind === 0) continue;
        const xa = Math.max(px0, Math.floor(xs[i][0]));
        const xb = Math.min(px1, Math.ceil(xs[i + 1][0]) - 1);
        for (let px = xa; px <= xb; px++) {
          const lo = Math.max(xs[i][0], px);
          const hi = Math.min(xs[i + 1][0], px + 1);
          if (hi > lo) cov[(py - py0) * w + (px - px0)] += (hi - lo) / SS;
        }
      }
    }
  }
  return { px0, py0, w, h, cov };
}

function makeTemplate(filled, w, h, px0, py0) {
  const list = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (filled[y * w + x]) list.push(x, y);
  const pixels = new Int16Array(list);
  const count = pixels.length / 2;
  return { w, h, px0, py0, pixels, count };
}

const TPL_CACHE = new Map();

// Build one regular template and one bold variant. The bold variant models
// Sonar's optional outline + small translation: base pixels plus a dilated copy
// shifted by one pixel.
function buildTemplates(ch, L, shear) {
  const s = 5 - Math.min(L, 5) * 0.65;
  const shq = Math.round(shear / 0.01) * 0.01;
  const key = ch + '|' + L + '|' + shq.toFixed(2);
  const cached = TPL_CACHE.get(key);
  if (cached) return cached;

  const r = rasterizeGlyph(ch, s, shq);
  const w = r.w;
  const h = r.h;
  const filled = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) if (r.cov[i] >= 0.45) filled[i] = 1;
  const base = makeTemplate(filled, w, h, r.px0, r.py0);

  const ox = 2;
  const oy = 2;
  const nw = w + 4;
  const nh = h + 4;
  const bf = new Uint8Array(nw * nh);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!filled[y * w + x]) continue;
    bf[(y + oy) * nw + (x + ox)] = 1;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + ox + dx + 1;
      const yy = y + oy + dy + 1;
      if (xx >= 0 && xx < nw && yy >= 0 && yy < nh) bf[yy * nw + xx] = 1;
    }
  }
  const bold = makeTemplate(bf, nw, nh, r.px0 - ox, r.py0 - oy);
  const templates = [base, bold];
  TPL_CACHE.set(key, templates);
  return templates;
}

// ---- Soft color-evidence map --------------------------------------------

function smoothRGB(raw, smR) {
  const R = new Float32Array(CAPTCHA_LENGTH);
  const G = new Float32Array(CAPTCHA_LENGTH);
  const B = new Float32Array(CAPTCHA_LENGTH);
  for (let i = 0; i < CAPTCHA_LENGTH; i++) {
    const c = RGB[raw[i] & 255];
    R[i] = c[0];
    G[i] = c[1];
    B[i] = c[2];
  }
  if (smR <= 0) return { R, G, B };
  const box = (src) => {
    const tmp = new Float32Array(CAPTCHA_LENGTH);
    const dst = new Float32Array(CAPTCHA_LENGTH);
    for (let y = 0; y < H; y++) {
      let sum = 0;
      let cnt = 0;
      for (let x = -smR; x <= smR; x++) if (x >= 0 && x < W) { sum += src[y * W + x]; cnt++; }
      for (let x = 0; x < W; x++) {
        tmp[y * W + x] = sum / cnt;
        const add = x + smR + 1;
        const sub = x - smR;
        if (add < W) { sum += src[y * W + add]; cnt++; }
        if (sub >= 0) { sum -= src[y * W + sub]; cnt--; }
      }
    }
    for (let x = 0; x < W; x++) {
      let sum = 0;
      let cnt = 0;
      for (let y = -smR; y <= smR; y++) if (y >= 0 && y < H) { sum += tmp[y * W + x]; cnt++; }
      for (let y = 0; y < H; y++) {
        dst[y * W + x] = sum / cnt;
        const add = y + smR + 1;
        const sub = y - smR;
        if (add < H) { sum += tmp[add * W + x]; cnt++; }
        if (sub >= 0) { sum -= tmp[sub * W + x]; cnt--; }
      }
    }
    return dst;
  };
  return { R: box(R), G: box(G), B: box(B) };
}

function buildEvidence(raw, opts) {
  const { R, G, B } = smoothRGB(raw, opts.smR);
  // Chromaticity vectors d = RGB - mean(RGB) live in a 2D zero-sum subspace.
  // The glyph fill is painted with the radial gradient, while the background
  // underneath is grayscale. For each radius bin, estimate the local gradient
  // chromaticity direction and strength from the most saturated pixels, then
  // score every pixel by how much more likely its chroma vector is under the
  // glyph color than under gray.
  const D3 = new Float32Array(CAPTCHA_LENGTH * 3);
  for (let i = 0; i < CAPTCHA_LENGTH; i++) {
    const m = (R[i] + G[i] + B[i]) / 3;
    D3[i * 3] = R[i] - m;
    D3[i * 3 + 1] = G[i] - m;
    D3[i * 3 + 2] = B[i] - m;
  }
  const binSize = opts.binSize;
  const nb = Math.ceil(200 / binSize);
  const bins = Array.from({ length: nb }, () => []);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const r = Math.hypot(x + 0.5, y + 0.5);
    bins[Math.min(nb - 1, Math.floor(r / binSize))].push(y * W + x);
  }
  const Dvec = Array.from({ length: nb }, () => [0, 0, 0]);
  for (let b = 0; b < nb; b++) {
    const arr = [];
    for (const i of bins[b]) {
      const dr = D3[i * 3];
      const dg = D3[i * 3 + 1];
      const db = D3[i * 3 + 2];
      const mag = Math.hypot(dr, dg, db);
      if (mag >= opts.selThr) arr.push([mag, i, dr, dg, db]);
    }
    if (arr.length < opts.minBin) continue;
    arr.sort((a, c) => c[0] - a[0]);
    const top = arr.slice(0, Math.max(opts.minBin, Math.floor(arr.length * opts.topFrac)));
    let sr = 0;
    let sg = 0;
    let sb = 0;
    for (const e of top) { sr += e[2]; sg += e[3]; sb += e[4]; }
    const n = top.length;
    sr /= n;
    sg /= n;
    sb /= n;
    const mm = Math.hypot(sr, sg, sb);
    if (mm < 1e-6) continue;
    const mags = top.map((e) => e[0]).sort((a, c) => a - c);
    const q = mags[Math.min(mags.length - 1, Math.floor(mags.length * opts.magQ))];
    const scale = q / mm;
    Dvec[b] = [sr * scale, sg * scale, sb * scale];
  }
  const Ds = Dvec.map((v) => v.slice());
  for (let b = 0; b < nb; b++) {
    const a = Dvec[Math.max(0, b - 1)];
    const c = Dvec[Math.min(nb - 1, b + 1)];
    const m = Dvec[b];
    for (let k = 0; k < 3; k++) Ds[b][k] = 0.25 * a[k] + 0.5 * m[k] + 0.25 * c[k];
  }
  const L = new Float32Array(CAPTCHA_LENGTH);
  const inv = 1 / (2 * opts.sigma2);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    const r = Math.hypot(x + 0.5, y + 0.5);
    const b = Math.min(nb - 1, Math.floor(r / binSize));
    const D = Ds[b];
    const dot = D3[i * 3] * D[0] + D3[i * 3 + 1] * D[1] + D3[i * 3 + 2] * D[2];
    const norm2 = D[0] * D[0] + D[1] * D[1] + D[2] * D[2];
    const v = (2 * dot - norm2) * inv;
    L[i] = Math.max(-opts.maxLLR, Math.min(opts.maxLLR, v));
  }
  return { L };
}

// ---- Template scoring and candidate search ------------------------------

function scoreTpl(tpl, bx, by, L) {
  const x0 = bx + tpl.px0;
  const y0 = by + tpl.py0;
  const px = tpl.pixels;
  const n = tpl.count;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const x = x0 + px[i * 2];
    const y = y0 + px[i * 2 + 1];
    if (x >= 0 && x < W && y >= 0 && y < H) s += L[y * W + x];
  }
  return s;
}

function scoreAt(ch, Lseq, x, y, L) {
  const shear = Math.sin(x + y) / 6;
  const tpls = buildTemplates(ch, Lseq, shear);
  let best = -Infinity;
  for (const tpl of tpls) {
    const sc = scoreTpl(tpl, Math.round(x), Math.round(y), L);
    if (sc > best) best = sc;
  }
  return best;
}

function generateCandidates(ev, opts) {
  const Lmap = ev.L;
  const results = [];
  for (const L of [3, 4]) {
    const s = 5 - L * 0.65;
    const baseY = (H + 25 / 2) / 2 + s;
    let beam = [{ seq: '', x: 0, y: baseY, sum: 0, ys: [] }];
    for (let i = 0; i < L; i++) {
      const next = [];
      for (const st of beam) {
        const yCands = [];
        if (i === 0) yCands.push(baseY);
        else {
          const lo = Math.max(baseY - 10 * (i + 1), st.y - 10);
          const hi = Math.min(baseY + 10 * (i + 1), st.y + 10);
          for (let y = Math.ceil((lo - baseY) / opts.yStep) * opts.yStep + baseY; y <= hi + 1e-9; y += opts.yStep) yCands.push(y);
        }
        for (const ch of ALPHABET) {
          let bestSc = -Infinity;
          let bestY = 0;
          for (const y of yCands) {
            const sc = scoreAt(ch, L, st.x, y, Lmap);
            if (sc > bestSc) { bestSc = sc; bestY = y; }
          }
          next.push({ seq: st.seq + ch, x: st.x, y: bestY, sum: st.sum + bestSc, last: ch, ys: [...st.ys, bestY] });
        }
      }
      next.sort((a, b) => b.sum - a.sum);
      beam = next.slice(0, opts.beamWidth).map((n) => ({
        seq: n.seq,
        x: n.x + GLYPHS[n.last].visualWidth * s + 2,
        y: n.y,
        sum: n.sum,
        ys: n.ys,
      }));
    }
    for (const b of beam) results.push({ seq: b.seq, sum: b.sum, ys: b.ys, length: L });
  }
  results.sort((a, b) => b.sum - a.sum);
  return results;
}

const STAMP = new Int32Array(CAPTCHA_LENGTH);
let stampId = 0;

// Score a whole candidate string over the union of its glyph masks. Each pixel
// contributes at most once, so overlapping glyphs do not double-count.
function evalSeq(seq, ys, bolds, Lmap) {
  const L = seq.length;
  const s = 5 - L * 0.65;
  stampId++;
  if (stampId > 0x7ffffff0) {
    STAMP.fill(0);
    stampId = 1;
  }
  let x = 0;
  let score = 0;
  for (let i = 0; i < L; i++) {
    const ch = seq[i];
    const y = ys[i];
    const shear = Math.sin(x + y) / 6;
    const tpls = buildTemplates(ch, L, shear);
    const tpl = tpls[bolds[i] ? 1 : 0];
    const x0 = Math.round(x) + tpl.px0;
    const y0 = Math.round(y) + tpl.py0;
    const px = tpl.pixels;
    const n = tpl.count;
    for (let j = 0; j < n; j++) {
      const xx = x0 + px[j * 2];
      const yy = y0 + px[j * 2 + 1];
      if (xx < 0 || xx >= W || yy < 0 || yy >= H) continue;
      const idx = yy * W + xx;
      if (STAMP[idx] !== stampId) {
        STAMP[idx] = stampId;
        score += Lmap[idx];
      }
    }
    x += GLYPHS[ch].visualWidth * s + 2;
  }
  return score;
}

function refinePlacement(seq, ys, bolds, Lmap, full) {
  const L = seq.length;
  const baseY = (H + 25 / 2) / 2 + (5 - L * 0.65);
  ys = ys.slice();
  bolds = bolds.slice();
  let score = evalSeq(seq, ys, bolds, Lmap);
  for (let pass = 0; pass < (full ? 5 : 3); pass++) {
    let improved = false;
    for (let i = 0; i < L; i++) {
      let bestY = ys[i];
      let bestB = bolds[i];
      let bestS = score;
      const yTry = [];
      if (i === 0) yTry.push(baseY);
      else {
        const lo = Math.max(baseY - 10 * (i + 1), ys[i] - (full ? 4 : 2));
        const hi = Math.min(baseY + 10 * (i + 1), ys[i] + (full ? 4 : 2));
        for (let y = Math.round(lo); y <= Math.round(hi); y++) yTry.push(y);
      }
      for (const y of yTry) for (const b of [0, 1]) {
        const oldY = ys[i];
        const oldB = bolds[i];
        ys[i] = y;
        bolds[i] = b;
        const sc = evalSeq(seq, ys, bolds, Lmap);
        if (sc > bestS + 1e-6) { bestS = sc; bestY = y; bestB = b; }
        ys[i] = oldY;
        bolds[i] = oldB;
      }
      if (bestS > score + 1e-6) {
        ys[i] = bestY;
        bolds[i] = bestB;
        score = bestS;
        improved = true;
      }
    }
    if (!improved) break;
  }
  return { ys, bolds, score };
}

function localSearch(seq, init, Lmap, opts, seedBudget) {
  const L = seq.length;
  let chars = seq.split('');
  let cur = refinePlacement(chars.join(''), init.ys, init.bolds, Lmap, true);
  const seen = new Map();
  const record = (cs, pl) => {
    const k = cs.join('');
    const prev = seen.get(k);
    if (!prev || prev.score < pl.score) seen.set(k, { seq: k, ys: pl.ys.slice(), bolds: pl.bolds.slice(), score: pl.score });
  };
  record(chars, cur);
  for (let pass = 0; pass < 4; pass++) {
    let anyImp = false;
    const cand = [];
    for (let i = 0; i < L; i++) {
      const old = chars[i];
      for (const ch of ALPHABET) {
        if (ch === old) continue;
        chars[i] = ch;
        const sc = evalSeq(chars.join(''), cur.ys, cur.bolds, Lmap);
        cand.push({ ch, i, sc });
      }
      chars[i] = old;
    }
    cand.sort((a, b) => b.sc - a.sc);
    const tried = new Set();
    for (const c of cand.slice(0, seedBudget)) {
      const key = c.i + ':' + c.ch;
      if (tried.has(key)) continue;
      tried.add(key);
      const cs = chars.slice();
      cs[c.i] = c.ch;
      const pl = refinePlacement(cs.join(''), cur.ys, cur.bolds, Lmap, false);
      record(cs, pl);
      if (pl.score > cur.score + 1e-6) { chars = cs; cur = pl; anyImp = true; }
    }
    if (!anyImp) break;
  }
  return [...seen.values()].sort((a, b) => b.score - a.score);
}

function solve(raw, opts = {}) {
  if (!raw || typeof raw.length !== 'number' || raw.length < CAPTCHA_LENGTH) {
    throw new Error(`CAPTCHA map data must be at least ${CAPTCHA_LENGTH} bytes (got ${raw && raw.length}).`);
  }
  const merged = { ...DEFAULTS, ...opts };
  const t0 = Date.now();
  const ev = buildEvidence(raw, merged);
  const gen = generateCandidates(ev, merged);
  const tGen = Date.now() - t0;

  const seeds = gen.slice(0, merged.seedCount);
  const pooled = new Map();
  for (const c of seeds) {
    const pl = refinePlacement(c.seq, c.ys, new Array(c.length).fill(0), ev.L, true);
    const prev = pooled.get(c.seq);
    if (!prev || pl.score > prev.score) pooled.set(c.seq, { seq: c.seq, ...pl });
  }
  const seedList = [...pooled.values()].sort((a, b) => b.score - a.score).slice(0, merged.localSeeds);
  for (const s of seedList) {
    const res = localSearch(s.seq, s, ev.L, merged, merged.charBudget);
    for (const r of res) {
      const prev = pooled.get(r.seq);
      if (!prev || prev.score < r.score) pooled.set(r.seq, r);
    }
  }
  const all = [...pooled.values()].sort((a, b) => b.score - a.score);
  return { all, timing: { tGen, total: Date.now() - t0 } };
}

// Return distinct candidates in descending score order.
function recognizeCaptcha(raw, opts = {}) {
  const result = solve(raw, opts);
  const seen = new Set();
  const candidates = [];
  for (const c of result.all) {
    if (seen.has(c.seq)) continue;
    seen.add(c.seq);
    candidates.push({ text: c.seq, score: Number(c.score.toFixed(3)) });
  }
  return { candidates, timing: result.timing };
}

function captchaCandidates(raw, count = MAX_ANSWERS, opts = {}) {
  return recognizeCaptcha(raw, opts).candidates.slice(0, Math.max(1, count)).map((c) => c.text);
}

module.exports = {
  recognizeCaptcha,
  captchaCandidates,
  solve,
  buildEvidence,
  buildTemplates,
  evalSeq,
  scoreTpl,
  generateCandidates,
  ALPHABET,
  GLYPHS,
  DEFAULTS,
  CAPTCHA_LENGTH,
  MAX_ANSWERS,
};
