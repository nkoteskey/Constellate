import type { WitnessVerifier } from './witness.js';
import { answerText } from './combinatorics.js';

/**
 * Edge-unfolding convex polyhedra into nets (docs/CHECKERS.md, built in). The step gives a convex polyhedron with
 * whole-number vertex coordinates and its faces; the answer is a set of edges to cut. The checker confirms:
 *
 * 1. the polyhedron is what the step says: each face flat and strictly convex, listed anticlockwise from outside,
 *    every edge in exactly two faces, every other vertex strictly inside each face's plane (so it is convex), and
 *    Euler's formula holds;
 * 2. the cut edges form a spanning tree of the vertices, so the uncut edges hinge the faces into one tree;
 * 3. unfolded flat along those hinges, no two faces overlap.
 *
 * Faces meeting at a vertex of the net are apart exactly (the face angles round a vertex of a convex polyhedron add
 * to less than 360°). For all other pairs, unfolding needs square roots, so step 3 uses interval arithmetic: every
 * number is a range of 192-bit fixed-point values guaranteed to contain the true value, rounded outward at each
 * step, and two faces pass only when the ranges prove a line separates them. Anything the ranges can't decide is
 * rejected, never guessed: a net where two faces not sharing a vertex touch exactly is rejected.
 */
export const NET_MAX_VERTICES = 200;
export const NET_MAX_FACES = 400; // a convex polyhedron with 200 vertices has at most 396 faces
export const NET_MAX_COORD = 1_000_000;

const ok = (detail: string) => ({ ok: true, detail });
const no = (detail: string) => ({ ok: false, detail });

// ── Interval arithmetic on 192-bit fixed point ─────────────────────────────────────────────────────────────────
export const P = 192n;
export const ONE = 1n << P;
export interface I { lo: bigint; hi: bigint }
const fdiv = (a: bigint, b: bigint) => { let q = a / b; if (a % b !== 0n && (a < 0n) !== (b < 0n)) q -= 1n; return q; };
const cdiv = (a: bigint, b: bigint) => -fdiv(-a, b);
export const iv = (n: bigint): I => ({ lo: n << P, hi: n << P });
export const add = (a: I, b: I): I => ({ lo: a.lo + b.lo, hi: a.hi + b.hi });
export const sub = (a: I, b: I): I => ({ lo: a.lo - b.hi, hi: a.hi - b.lo });
export function mul(a: I, b: I): I {
  const ps = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
  let mn = ps[0], mx = ps[0];
  for (const p of ps) { if (p < mn) mn = p; if (p > mx) mx = p; }
  return { lo: fdiv(mn, ONE), hi: cdiv(mx, ONE) };
}
export function div(a: I, b: I): I {
  if (b.lo <= 0n && b.hi >= 0n) throw new Error('division by a range containing zero');
  return mul(a, { lo: fdiv(ONE * ONE, b.hi), hi: cdiv(ONE * ONE, b.lo) }); // 1/x is decreasing on each sign
}
/** Floor square root: Newton's method from a power of two at or above the root, so it only descends. */
function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) { const y = (x + n / x) >> 1n; if (y >= x) return x; x = y; }
}
export function sqrtI(a: I): I {
  if (a.lo < 0n) throw new Error('square root of a range below zero');
  const lo = isqrt(a.lo * ONE), hiSq = a.hi * ONE, r = isqrt(hiSq);
  return { lo, hi: r * r === hiSq ? r : r + 1n };
}
export const pos = (a: I) => a.lo > 0n;
export const negI = (a: I) => a.hi < 0n;

// ── The polyhedron ─────────────────────────────────────────────────────────────────────────────────────────────
export type V3 = [bigint, bigint, bigint];
const s3 = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

export interface Poly { V: V3[]; F: number[][]; normal: V3[]; edges: Map<string, [number, number]> /* "a-b" (a<b) → [face where a→b, face where b→a] */ }
export const ek = (a: number, b: number) => (a < b ? `${a}-${b}` : `${b}-${a}`);

export function polyOf(spec: Record<string, unknown>): Poly | string {
  const vs = spec.vertices, fs = spec.faces;
  if (!Array.isArray(vs) || vs.length < 4 || vs.length > NET_MAX_VERTICES) return `the check needs "vertices": 4 to ${NET_MAX_VERTICES} [x, y, z] points`;
  if (!Array.isArray(fs) || fs.length < 4 || fs.length > NET_MAX_FACES) return `the check needs "faces": 4 to ${NET_MAX_FACES} lists of vertex numbers`;
  const V: V3[] = [];
  for (const v of vs) {
    if (!Array.isArray(v) || v.length !== 3 || !v.every((c) => Number.isInteger(c) && Math.abs(c as number) <= NET_MAX_COORD)) return `the check needs whole-number vertex coordinates up to ${NET_MAX_COORD}`;
    V.push(v.map((c) => BigInt(c as number)) as V3);
  }
  const F: number[][] = [];
  for (const f of fs) {
    if (!Array.isArray(f) || f.length < 3 || !f.every((i) => Number.isInteger(i) && i >= 0 && i < V.length) || new Set(f).size !== f.length) return 'the check needs each face as 3 or more distinct vertex numbers';
    F.push(f as number[]);
  }
  const normal: V3[] = [], edges = new Map<string, [number, number]>(), directed = new Set<string>();
  for (const [fi, f] of F.entries()) {
    let n: V3 = [0n, 0n, 0n];
    for (let i = 0; i < f.length; i++) { const c = cross(V[f[i]], V[f[(i + 1) % f.length]]); n = [n[0] + c[0], n[1] + c[1], n[2] + c[2]]; }
    if (!n[0] && !n[1] && !n[2]) return `the check's face ${fi} has no area`;
    for (const w of f) if (dot(n, s3(V[w], V[f[0]])) !== 0n) return `the check's face ${fi} isn't flat`;
    for (let i = 0; i < f.length; i++) {
      const a = V[f[i]], b = V[f[(i + 1) % f.length]], c = V[f[(i + 2) % f.length]];
      if (dot(cross(s3(b, a), s3(c, b)), n) <= 0n) return `the check's face ${fi} isn't strictly convex, anticlockwise from outside`;
      const d = `${f[i]}>${f[(i + 1) % f.length]}`;
      if (directed.has(d)) return `the check's edge ${f[i]}–${f[(i + 1) % f.length]} runs the same way in two faces`;
      directed.add(d);
      const k = ek(f[i], f[(i + 1) % f.length]), e = edges.get(k) ?? [-1, -1];
      e[f[i] < f[(i + 1) % f.length] ? 0 : 1] = fi; edges.set(k, e);
    }
    const inFace = new Set(f);
    for (let w = 0; w < V.length; w++) if (!inFace.has(w) && dot(n, s3(V[w], V[f[0]])) >= 0n) return `the check's polyhedron isn't strictly convex at face ${fi} (vertex ${w})`;
    normal.push(n);
  }
  for (const [k, e] of edges) if (e[0] < 0 || e[1] < 0) return `the check's edge ${k} isn't in exactly two faces`;
  const used = new Set(F.flat());
  if (used.size !== V.length) return 'the check has a vertex in no face';
  if (V.length - edges.size + F.length !== 2) return 'the check\'s polyhedron fails Euler\'s formula';
  return { V, F, normal, edges };
}

/** The cut edges: pairs of vertex numbers, in any of "0 1, 2 3", "(0,1) (2,3)" or JSON [[0,1],[2,3]]. */
export function cutsOf(output: string, poly: Poly): Set<string> | string {
  const text = answerText(output, 20_000);
  if (text === null) return 'answer too long';
  if (/[^\d\s,()[\]\-–:;]/.test(text)) return 'give the cut edges as pairs of vertex numbers, e.g. "(0,1) (1,2)"';
  const nums = [...text.matchAll(/\d+/g)].map((m) => Number(m[0]));
  if (nums.length % 2) return 'an odd number of vertex numbers: edges come in pairs';
  const cuts = new Set<string>();
  for (let i = 0; i < nums.length; i += 2) {
    const k = ek(nums[i], nums[i + 1]);
    if (!poly.edges.has(k)) return `(${nums[i]},${nums[i + 1]}) isn't an edge of the polyhedron`;
    if (cuts.has(k)) return `edge ${k} is cut twice`;
    cuts.add(k);
  }
  if (cuts.size !== poly.V.length - 1) return `${cuts.size} cut edges; a spanning tree of ${poly.V.length} vertices has ${poly.V.length - 1}`;
  const parent = poly.V.map((_, i) => i), find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  for (const k of cuts) { const [a, b] = k.split('-').map(Number); const ra = find(a), rb = find(b); if (ra === rb) return 'the cut edges contain a cycle: the net would fall apart'; parent[ra] = rb; }
  return cuts;
}

/** The hinge tree: faces joined by uncut edges, parent first (breadth-first from face 0). */
export function hingeTree(poly: Poly, cuts: Set<string>): { order: number[]; parent: Map<number, { face: number; a: number; b: number }> } | string {
  const adj = poly.F.map(() => [] as { face: number; a: number; b: number }[]);
  for (const [k, [f1, f2]] of poly.edges) {
    if (cuts.has(k)) continue;
    const [lo, hi] = k.split('-').map(Number);
    adj[f1].push({ face: f2, a: lo, b: hi }); // in f1 the edge runs lo→hi
    adj[f2].push({ face: f1, a: hi, b: lo }); // in f2 it runs hi→lo
  }
  const order = [0], parent = new Map<number, { face: number; a: number; b: number }>(), seen = new Set([0]);
  for (let i = 0; i < order.length; i++) for (const h of adj[order[i]]) if (!seen.has(h.face)) { seen.add(h.face); parent.set(h.face, { face: order[i], a: h.a, b: h.b }); order.push(h.face); }
  if (order.length !== poly.F.length) return 'the uncut edges don\'t join all the faces';
  return { order, parent };
}

/** Which faces show vertex v at the same point of the net: faces around v joined by uncut edges at v. */
export function sameImage(poly: Poly, cuts: Set<string>): (v: number, f: number, g: number) => boolean {
  const parent = new Map<string, string>();
  const find = (x: string): string => { const p = parent.get(x) ?? x; if (p === x) return x; const r = find(p); parent.set(x, r); return r; };
  for (const [k, [f1, f2]] of poly.edges) if (!cuts.has(k)) for (const v of k.split('-').map(Number)) { const a = find(`${v}:${f1}`), b = find(`${v}:${f2}`); if (a !== b) parent.set(a, b); }
  return (v, f, g) => find(`${v}:${f}`) === find(`${v}:${g}`);
}

export type Pt = { x: I; y: I };
const sq = (a: V3) => dot(a, a);

/** Method A: each face in its own plane coordinates, then moved rigidly onto its parent's hinge. */
export function unfoldA(poly: Poly, tree: { order: number[]; parent: Map<number, { face: number; a: number; b: number }> }): Map<number, Pt>[] {
  const placed: Map<number, Pt>[] = poly.F.map(() => new Map());
  const intrinsic = (fi: number) => {
    const f = poly.F[fi], n = poly.normal[fi], v0 = poly.V[f[0]], e = s3(poly.V[f[1]], v0);
    const sE = sqrtI(iv(sq(e))), sEN = sqrtI(iv(sq(e) * sq(n)));
    return new Map(f.map((w) => { const d = s3(poly.V[w], v0); return [w, { x: div(iv(dot(d, e)), sE), y: div(iv(dot(cross(e, d), n)), sEN) }]; }));
  };
  for (const fi of tree.order) {
    const own = intrinsic(fi), par = tree.parent.get(fi);
    if (!par) { placed[fi] = own; continue; }
    const Pa = placed[par.face].get(par.a)!, Pb = placed[par.face].get(par.b)!;
    const ga = own.get(par.a)!, gb = own.get(par.b)!;
    const L = sqrtI(iv(sq(s3(poly.V[par.a], poly.V[par.b]))));
    const ux = div(sub(ga.x, gb.x), L), uy = div(sub(ga.y, gb.y), L), wx = div(sub(Pa.x, Pb.x), L), wy = div(sub(Pa.y, Pb.y), L);
    const cos = add(mul(ux, wx), mul(uy, wy)), sin = sub(mul(ux, wy), mul(uy, wx));
    for (const [w, g] of own) {
      if (w === par.a) { placed[fi].set(w, Pa); continue; }
      if (w === par.b) { placed[fi].set(w, Pb); continue; }
      const dx = sub(g.x, gb.x), dy = sub(g.y, gb.y);
      placed[fi].set(w, { x: add(Pb.x, sub(mul(cos, dx), mul(sin, dy))), y: add(Pb.y, add(mul(sin, dx), mul(cos, dy))) });
    }
  }
  return placed;
}

/**
 * Faces f and g of the net: certified separated (true), or why not.
 *
 * Faces that show a shared vertex at the same point of the net are apart exactly, with no arithmetic: around a
 * vertex of a convex polyhedron the face angles add to less than 360°, the faces joined there by uncut edges are
 * fanned out around that point without wrapping round, and each face lies inside its own corner there. Otherwise a
 * separating line is sought along an edge of either face: that face lies on its own side exactly (it is convex),
 * so only the other needs certifying, every vertex strictly past the line.
 */
export function separatedA(poly: Poly, placed: Map<number, Pt>[], same: (v: number, f: number, g: number) => boolean, f: number, g: number): true | string {
  if (sharesPoint(poly, same, f, g)) return true;
  for (const [A, B] of [[f, g], [g, f]]) {
    const fa = poly.F[A];
    for (let i = 0; i < fa.length; i++) {
      const p = placed[A].get(fa[i])!, q = placed[A].get(fa[(i + 1) % fa.length])!;
      const nx = sub(p.y, q.y), ny = sub(q.x, p.x); // left normal of p→q: A's side (A runs anticlockwise)
      if (poly.F[B].every((v) => negI(add(mul(sub(placed[B].get(v)!.x, p.x), nx), mul(sub(placed[B].get(v)!.y, p.y), ny))))) return true;
    }
  }
  return `faces ${f} and ${g} overlap in the net, or touch too closely to tell`;
}

/** Whether faces f and g show some shared vertex at the same point of the net (then they're fanned apart there). */
export function sharesPoint(poly: Poly, same: (v: number, f: number, g: number) => boolean, f: number, g: number): boolean {
  return poly.F[f].some((v) => poly.F[g].includes(v) && same(v, f, g));
}

export function unfoldCheck(poly: Poly, cuts: Set<string>, unfold = unfoldA, separated = separatedA): string | null {
  const tree = hingeTree(poly, cuts);
  if (typeof tree === 'string') return tree;
  const placed = unfold(poly, tree);
  const same = sameImage(poly, cuts);
  const hinged = new Set([...tree.parent].map(([c, p]) => `${Math.min(c, p.face)}:${Math.max(c, p.face)}`));
  // Bounding boxes first: most pairs are far apart.
  const box = placed.map((m) => { const ps = [...m.values()]; return { x0: ps.reduce((a, p) => (p.x.lo < a ? p.x.lo : a), ps[0].x.lo), x1: ps.reduce((a, p) => (p.x.hi > a ? p.x.hi : a), ps[0].x.hi), y0: ps.reduce((a, p) => (p.y.lo < a ? p.y.lo : a), ps[0].y.lo), y1: ps.reduce((a, p) => (p.y.hi > a ? p.y.hi : a), ps[0].y.hi) }; });
  for (let f = 0; f < poly.F.length; f++) for (let g = f + 1; g < poly.F.length; g++) {
    if (hinged.has(`${f}:${g}`)) continue; // across a hinge: on opposite sides of it by construction
    if (box[f].x1 < box[g].x0 || box[g].x1 < box[f].x0 || box[f].y1 < box[g].y0 || box[g].y1 < box[f].y0) continue;
    const r = separated(poly, placed, same, f, g);
    if (r !== true) return r;
  }
  return null;
}

export const polyhedronNetVerifier: WitnessVerifier = {
  name: 'polyhedron_net', machineOnly: true, witness: true,
  shape: `check {"vertices": [[x, y, z] whole numbers], "faces": [[vertex numbers, anticlockwise from outside]]} (≤ ${NET_MAX_VERTICES} vertices, ≤ ${NET_MAX_FACES} faces); answer: the edges to cut as pairs of vertex numbers, e.g. "(0,1) (1,2)": a spanning tree of the vertices whose unfolding doesn't overlap`,
  async check(spec, output) {
    const poly = polyOf(spec);
    if (typeof poly === 'string') return no(poly);
    const cuts = cutsOf(output, poly);
    if (typeof cuts === 'string') return no(cuts);
    let why: string | null;
    try { why = unfoldCheck(poly, cuts); } catch (e) { return no(`can't decide: ${(e as Error).message}`); }
    return why ? no(why) : ok(`a net: ${poly.V.length - 1} cut edges form a spanning tree, and the ${poly.F.length} faces unfold without overlapping (certified with 192-bit interval arithmetic)`);
  },
};
