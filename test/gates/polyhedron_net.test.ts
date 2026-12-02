import { describe, it, expect } from 'vitest';
import { polyhedronNetVerifier, polyOf, iv, mul, div, sqrtI, sub, ONE } from '../../src/work/polyhedron-net.js';
import { POLYHEDRON_SECOND } from '../../src/work/second-polyhedron.js';
import { CUBE } from '../../src/work/structure-controls.js';
import { benchmark, steepestCut, rng } from '../../src/work/polyhedra.js';

/**
 * Unfolding convex polyhedra into nets (src/work/polyhedron-net.ts): the polyhedron is checked exactly, the cuts
 * must form a spanning tree, and the unfolded faces must be certified apart by interval arithmetic, or, where two
 * faces meet at a point of the net, by the angle sum at that vertex. Two separately written checkers must agree.
 */
const edgesOf = (faces: number[][]) => [...new Set(faces.flatMap((f) => f.map((v, i) => { const w = f[(i + 1) % f.length]; return v < w ? `${v}-${w}` : `${w}-${v}`; })))];

describe('polyhedron nets', () => {
  it('the interval arithmetic always contains the true value', () => {
    const two = sqrtI(iv(2n));
    expect(two.lo * two.lo <= 2n * ONE * ONE && two.hi * two.hi >= 2n * ONE * ONE).toBe(true);
    expect(two.hi - two.lo).toBeLessThanOrEqual(1n); // tight
    const third = div(iv(1n), iv(3n));
    expect(third.lo * 3n <= ONE && third.hi * 3n >= ONE).toBe(true);
    const back = mul(third, iv(3n));
    expect(back.lo <= ONE && back.hi >= ONE).toBe(true);
    expect(() => div(iv(1n), sub(iv(1n), iv(1n)))).toThrow(/zero/);
  });

  it('every one of the cube’s 384 cut trees is a net, and both checkers say so', async () => {
    const edges = edgesOf(CUBE.faces);
    expect(edges).toHaveLength(12);
    let trees = 0;
    for (let m = 0; m < 1 << 12; m++) {
      if (m.toString(2).split('1').length - 1 !== 7) continue;
      const pick = edges.filter((_, i) => (m >> i) & 1);
      const parent = [...Array(8).keys()], find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
      if (!pick.every((e) => { const [a, b] = e.split('-').map(Number); const ra = find(a), rb = find(b); if (ra === rb) return false; parent[ra] = rb; return true; })) continue;
      trees++;
      const answer = pick.map((e) => `(${e.replace('-', ',')})`).join(' ');
      const a = await polyhedronNetVerifier.check(CUBE, answer), b = await POLYHEDRON_SECOND.polyhedron_net(CUBE, answer);
      expect(a.ok, `${answer}: ${a.detail}`).toBe(true);
      expect(b.ok, `${answer}: ${b.detail}`).toBe(true);
    }
    expect(trees).toBe(384);
  });

  it('both checkers agree on random cuts of generated polyhedra, round and flat', async () => {
    let nets = 0, overlaps = 0;
    for (const [n, stretch, seed] of [[20, [1, 1, 1], 2], [30, [1, 1, 0.1], 7]] as const) {
      const p = benchmark(n, seed, stretch as [number, number, number]);
      const r = rng(seed);
      for (let k = 0; k < 8; k++) {
        const answer = steepestCut(p, [r() - 0.5, r() - 0.5, r() - 0.5]).map(([a, b]) => `(${a},${b})`).join(' ');
        const a = await polyhedronNetVerifier.check(p, answer), b = await POLYHEDRON_SECOND.polyhedron_net(p, answer);
        expect(a.ok).toBe(b.ok);
        if (a.ok) nets++; else { overlaps++; expect(a.detail).toMatch(/overlap/); }
      }
    }
    expect(nets).toBeGreaterThan(0);
  });

  it('refuses polyhedra that aren’t what they say, before any work', () => {
    expect(polyOf({ ...CUBE, vertices: [...CUBE.vertices.slice(0, 7), [1, 1, 2]] })).toMatch(/isn't flat|strictly convex/);
    expect(polyOf({ ...CUBE, faces: CUBE.faces.slice(1) })).toMatch(/exactly two faces|Euler|in no face/);
    expect(polyOf({ ...CUBE, vertices: CUBE.vertices.map(([x, y, z]) => [x * 5_000_000, y, z]) })).toMatch(/up to 1000000/);
  });
});
