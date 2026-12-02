/**
 * Benchmark convex polyhedra for the unfolding problem (src/seed/example-problems.ts): whole-number points from a
 * fixed seed, and their exact convex hull. Same seed in, same polyhedron out, on every computer. Only used to
 * write the problem's steps; the checker (src/work/polyhedron-net.ts) re-checks everything it is given.
 */
type V3 = [number, number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** A small deterministic generator (mulberry32). */
export function rng(seed: number) {
  let t = seed >>> 0;
  return () => { t = (t + 0x6d2b79f5) >>> 0; let r = Math.imul(t ^ (t >>> 15), 1 | t); r ^= r + Math.imul(r ^ (r >>> 7), 61 | r); return ((r ^ (r >>> 14)) >>> 0) / 4294967296; };
}

/** Points near a sphere (or a stretched one), rounded to whole numbers. */
export function points(n: number, seed: number, radius = 1000, stretch: V3 = [1, 1, 1]): V3[] {
  const r = rng(seed), out: V3[] = [], seen = new Set<string>();
  while (out.length < n) {
    const z = 2 * r() - 1, t = 2 * Math.PI * r(), s = Math.sqrt(1 - z * z);
    const p: V3 = [Math.round(radius * stretch[0] * s * Math.cos(t)), Math.round(radius * stretch[1] * s * Math.sin(t)), Math.round(radius * stretch[2] * z)];
    const k = p.join(',');
    if (!seen.has(k)) { seen.add(k); out.push(p); }
  }
  return out;
}

/**
 * The convex hull, as faces of vertex numbers anticlockwise from outside (triangles; exact integer arithmetic).
 * Returns null when four points are coplanar on the hull, or a point isn't a hull vertex (pick another seed).
 */
export function hull(P: V3[]): { vertices: V3[]; faces: number[][] } | null {
  const n = P.length, faces: number[][] = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) for (let k = j + 1; k < n; k++) {
    const nrm = cross(sub(P[j], P[i]), sub(P[k], P[i]));
    let pos = 0, neg = 0, zero = 0;
    for (let w = 0; w < n; w++) { if (w === i || w === j || w === k) continue; const d = dot(nrm, sub(P[w], P[i])); if (d > 0) pos++; else if (d < 0) neg++; else zero++; }
    if (pos && neg) continue;
    if (zero) return null;
    faces.push(pos ? [i, k, j] : [i, j, k]); // outward: all other points behind
  }
  const used = new Set(faces.flat());
  if (used.size !== n) return null;
  return { vertices: P, faces };
}

/** A benchmark polyhedron: the hull of n points from `seed`, trying later seeds until the hull is clean. */
export function benchmark(n: number, seed: number, stretch: V3 = [1, 1, 1]) {
  for (let s = seed; s < seed + 1000; s++) { const h = hull(points(n, s, 1000, stretch)); if (h) return { ...h, seed: s }; }
  throw new Error('no clean hull');
}

/**
 * The steepest-edge cut (a known heuristic, not always a net): from every vertex but the highest in direction c,
 * cut the edge that climbs most steeply. Those edges form a spanning tree, since each climbs.
 */
export function steepestCut(poly: { vertices: V3[]; faces: number[][] }, c: V3): [number, number][] {
  const nb = new Map<number, Set<number>>();
  for (const f of poly.faces) for (let i = 0; i < f.length; i++) { const a = f[i], b = f[(i + 1) % f.length]; (nb.get(a) ?? nb.set(a, new Set()).get(a)!).add(b); (nb.get(b) ?? nb.set(b, new Set()).get(b)!).add(a); }
  const h = (v: number) => dot(c, poly.vertices[v]);
  const out: [number, number][] = [];
  for (const [v, ns] of nb) {
    let best = -1, slope = 0;
    for (const u of ns) { const d = sub(poly.vertices[u], poly.vertices[v]); const s = dot(c, d) / Math.sqrt(dot(d, d)); if (s > slope) { slope = s; best = u; } }
    if (best >= 0) out.push([v, best]);
  }
  return out;
}
