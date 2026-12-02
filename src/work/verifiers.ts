import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { leanProjectVerifier } from './lean-project.js';
import { WITNESS_VERIFIERS } from './witness.js';
import { COMBINATORICS_VERIFIERS } from './combinatorics.js';
import { hadamardGsVerifier } from './hadamard.js';
import { unsatDratVerifier } from './drat.js';
import { STRUCTURE_VERIFIERS } from './structures.js';
import { argmapVerifier } from './argmap.js';
import { polyhedronNetVerifier } from './polyhedron-net.js';

/**
 * Machine checks for "definition of done". Only problems with checkable
 * progress enter the queue, so every problem names one of these.
 * Every node re-runs the check itself before accepting a checkpoint.
 */
export interface Verifier {
  readonly name: string;
  check(spec: Record<string, unknown>, output: string): Promise<{ ok: boolean; detail: string }>;
  /** Machine work: the step is done by running something (e.g. building a Lean project), not by a model. */
  work?(spec: Record<string, unknown>): Promise<string>;
  /** The machine check is the whole judgement; no model opinion is asked for. */
  readonly machineOnly?: boolean;
  /** Open search with a witness answer: lent computers don't try it with blind model calls (src/work/witness.ts). */
  readonly witness?: boolean;
  /** Whether this computer can run it (e.g. has Lean installed). Steps it can't run are left for others. */
  available?(): boolean;
  /** The step's "check" and the answer format, in one line: shown to agents that plan or propose problems. */
  readonly shape?: string;
}

const lastToken = (s: string) => s.trim().split(/\s+/).pop() ?? '';

/** Exact answers with a known expected value. */
export const exactVerifier: Verifier = {
  name: 'exact',
  shape: 'check {"expected": "<value>"}; answer: ends with exactly that value as its last word',
  async check(spec, output) {
    const want = String(spec.expected ?? '');
    const got = lastToken(output);
    return got === want ? { ok: true, detail: 'exact match' } : { ok: false, detail: `expected ${want}, got ${got.slice(0, 40)}` };
  },
};

/** Recomputes a deterministic quantity (the toy problem used by the Phase 3 gate). */
export const sumSquaresModVerifier: Verifier = {
  name: 'sum_squares_mod',
  shape: 'check {"from", "to", "mod"}; answer: ends with (from² + … + to²) mod "mod" (a toy problem for tests)',
  async check(spec, output) {
    const { from, to, mod } = spec as { from: number; to: number; mod: number };
    let s = 0n;
    for (let i = BigInt(from); i <= BigInt(to); i++) s = (s + i * i) % BigInt(mod);
    const got = lastToken(output);
    return got === s.toString() ? { ok: true, detail: 'recomputed' } : { ok: false, detail: `recomputed ${s}, got ${got}` };
  },
};

/**
 * Lean 4: the output is a proof file. Done means the local `lean` binary
 * accepts it and it contains no `sorry`/`admit`. Needs a Lean toolchain on
 * the verifying machine (not available in the build session).
 */
export const leanVerifier: Verifier = {
  name: 'lean',
  shape: 'check {"statement": "<the theorem, as Lean source>"}; answer: a Lean 4 file that states it and proves it with no sorry or admit (needs Lean on the checking computer)',
  async check(spec, output) {
    if (/\bsorry\b|\badmit\b/.test(output)) return { ok: false, detail: 'proof contains sorry/admit' };
    const statement = String(spec.statement ?? '');
    if (statement && !output.includes(statement)) return { ok: false, detail: 'proof does not state the required theorem' };
    const dir = mkdtempSync(join(tmpdir(), 'constellate-lean-'));
    const file = join(dir, 'Proof.lean');
    writeFileSync(file, output);
    const bin = process.env.CONSTELLATE_LEAN ?? 'lean';
    return new Promise((res) => {
      const p = spawn(bin, [file], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const timer = setTimeout(() => p.kill(), Number(spec.timeout_ms ?? 120_000));
      p.on('error', () => { clearTimeout(timer); res({ ok: false, detail: 'lean is not installed on this machine' }); });
      p.on('close', (code) => { clearTimeout(timer); res(code === 0 ? { ok: true, detail: 'lean accepted the proof' } : { ok: false, detail: out.slice(0, 400) }); });
    });
  },
};

export class VerifierRegistry {
  private m = new Map<string, Verifier>();
  constructor(vs: Verifier[] = [exactVerifier, sumSquaresModVerifier, leanVerifier, leanProjectVerifier, ...WITNESS_VERIFIERS, ...COMBINATORICS_VERIFIERS, hadamardGsVerifier, unsatDratVerifier, ...STRUCTURE_VERIFIERS, argmapVerifier, polyhedronNetVerifier]) { for (const v of vs) this.m.set(v.name, v); }
  register(v: Verifier) { this.m.set(v.name, v); }
  get(name: string) { return this.m.get(name); }
  names() { return [...this.m.keys()]; }
  /** One line per check: its name, whether it is a witness search, and its check/answer format. */
  shapes() { return [...this.m.values()].map((v) => `- ${v.name}${v.witness ? ' (witness: hard to find, instant to check)' : ''}: ${v.shape ?? 'see its source'}`).join('\n'); }
}
