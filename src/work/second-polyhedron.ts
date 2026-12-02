import type { Check } from './second-checkers.js';
import { polyOf, cutsOf, hingeTree, sameImage, sharesPoint, iv, add, sub, mul, div, sqrtI, pos, negI, type Poly, type Pt, type I, type V3 } from './polyhedron-net.js';

/**
 * The second check for polyhedron nets (src/work/polyhedron-net.ts), by different methods. It shares the reading
 * of the polyhedron and the cut tree, and the interval arithmetic, not the geometry that decides:
 *
 * - each vertex is placed from its two distances to the hinge's ends (the first rotates whole faces);
 * - faces are kept apart by showing no edge of one crosses an edge of the other and neither holds the other's
 *   vertex (the first looks for a separating line). Faces meeting at a point of the net are apart by the same
 *   angle-sum argument as in the first.
 */
const yes = (detail: string) => ({ ok: true, detail });
const nope = (detail: string) => ({ ok: false, detail });
const d2 = (a: V3, b: V3) => { const x = a[0] - b[0], y = a[1] - b[1], z = a[2] - b[2]; return x * x + y * y + z * z; };

function unfoldB(poly: Poly, tree: ReturnType<typeof hingeTree> & object): Map<number, Pt>[] {
  const placed: Map<number, Pt>[] = poly.F.map(() => new Map());
  const [r, ...rest] = tree.order;
  // The root: its first vertex at the origin, its second along the x axis, the rest by distances, anticlockwise.
  const f0 = poly.F[r];
  placed[r].set(f0[0], { x: iv(0n), y: iv(0n) });
  placed[r].set(f0[1], { x: sqrtI(iv(d2(poly.V[f0[0]], poly.V[f0[1]]))), y: iv(0n) });
  const byDistances = (a: number, b: number, Pa: Pt, Pb: Pt, w: number, left: boolean): Pt => {
    const L2 = d2(poly.V[a], poly.V[b]), L = sqrtI(iv(L2));
    const t = div(iv(d2(poly.V[w], poly.V[a]) - d2(poly.V[w], poly.V[b]) + L2), add(L, L)); // along a→b from a
    const h = sqrtI(sub(iv(d2(poly.V[w], poly.V[a])), mul(t, t)));
    const ux = div(sub(Pb.x, Pa.x), L), uy = div(sub(Pb.y, Pa.y), L);
    const nx = left ? sub(iv(0n), uy) : uy, ny = left ? ux : sub(iv(0n), ux);
    return { x: add(Pa.x, add(mul(t, ux), mul(h, nx))), y: add(Pa.y, add(mul(t, uy), mul(h, ny))) };
  };
  for (const w of f0.slice(2)) placed[r].set(w, byDistances(f0[0], f0[1], placed[r].get(f0[0])!, placed[r].get(f0[1])!, w, true));
  for (const fi of rest) {
    const par = tree.parent.get(fi)!, Pa = placed[par.face].get(par.a)!, Pb = placed[par.face].get(par.b)!;
    // The parent has the hinge running a→b with itself on the left; this face lies to its right.
    for (const w of poly.F[fi]) placed[fi].set(w, w === par.a ? Pa : w === par.b ? Pb : byDistances(par.a, par.b, Pa, Pb, w, false));
  }
  return placed;
}

const orient = (p: Pt, q: Pt, r: Pt): I => sub(mul(sub(q.x, p.x), sub(r.y, p.y)), mul(sub(q.y, p.y), sub(r.x, p.x)));
const sgn = (x: I): 1 | -1 | 0 => (pos(x) ? 1 : negI(x) ? -1 : 0); // 0: undecided (or truly zero)

function apartB(poly: Poly, placed: Map<number, Pt>[], f: number, g: number): boolean {
  const P = (face: number, v: number) => placed[face].get(v)!;
  const edges = (face: number) => poly.F[face].map((v, i, a) => [v, a[(i + 1) % a.length]] as const);
  // No crossing: for each edge pair, one segment's ends lie strictly on one side of the other's line.
  for (const [a, b] of edges(f)) for (const [c, d] of edges(g)) {
    const pa = P(f, a), pb = P(f, b), pc = P(g, c), pd = P(g, d);
    const o1 = sgn(orient(pa, pb, pc)), o2 = sgn(orient(pa, pb, pd)), o3 = sgn(orient(pc, pd, pa)), o4 = sgn(orient(pc, pd, pb));
    if ((o1 !== 0 && o1 === o2) || (o3 !== 0 && o3 === o4)) continue;
    // Otherwise (for instance two edges on one line): apart if their extents along one edge's direction don't meet.
    const ux = sub(pb.x, pa.x), uy = sub(pb.y, pa.y), along = (p: Pt) => add(mul(sub(p.x, pa.x), ux), mul(sub(p.y, pa.y), uy));
    const e0 = iv(0n), e1 = along(pb), f0 = along(pc), f1 = along(pd);
    const hiE = e1.hi > e0.hi ? e1.hi : e0.hi, loE = e1.lo < e0.lo ? e1.lo : e0.lo, hiF = f1.hi > f0.hi ? f1.hi : f0.hi, loF = f1.lo < f0.lo ? f1.lo : f0.lo;
    if (!(hiE < loF || hiF < loE)) return false;
  }
  // Neither holds a vertex of the other: some edge has it strictly on its right (faces run anticlockwise).
  const outside = (face: number, p: Pt) => edges(face).some(([a, b]) => sgn(orient(P(face, a), P(face, b), p)) === -1);
  return outside(f, P(g, poly.F[g][0])) && outside(g, P(f, poly.F[f][0]));
}

export const POLYHEDRON_SECOND: Record<string, Check> = {
  async polyhedron_net(spec, output) {
    const poly = polyOf(spec);
    if (typeof poly === 'string') return nope(poly);
    const cuts = cutsOf(output, poly);
    if (typeof cuts === 'string') return nope(cuts);
    const tree = hingeTree(poly, cuts);
    if (typeof tree === 'string') return nope(tree);
    try {
      const placed = unfoldB(poly, tree), same = sameImage(poly, cuts);
      const hinged = new Set([...tree.parent].map(([c, p]) => `${Math.min(c, p.face)}:${Math.max(c, p.face)}`));
      for (let f = 0; f < poly.F.length; f++) for (let g = f + 1; g < poly.F.length; g++) {
        if (hinged.has(`${f}:${g}`)) continue;
        if (sharesPoint(poly, same, f, g)) continue; // fanned apart round a shared point (the same argument as the first)
        if (!apartB(poly, placed, f, g)) return nope(`faces ${f} and ${g} aren't shown apart`);
      }
    } catch (e) { return nope(`can't decide: ${(e as Error).message}`); }
    return yes('no two faces overlap, checked edge by edge');
  },
};
