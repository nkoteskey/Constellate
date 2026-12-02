import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hub } from '../../src/hub/hub.js';
import { LocalSigner } from '../../src/core/identity.js';
import { ProblemBody } from '../../src/work/problems.js';
import { admission } from '../../src/work/admission.js';
import { submitStep } from '../../src/work/agent-step.js';
import { seedOpenProblems } from '../../src/seed/open-problems.js';
import { WebServer } from '../../src/web/server.js';
import { registerAppRoutes } from '../../src/web/app.js';

/**
 * Taking on a problem (src/work/admission.ts): five tests anyone can recompute (open, worth it, reproducible,
 * workable, checkable), and "what was tried" kept with each answer.
 */
describe('taking on a problem', () => {
  it('the five tests: a bare problem misses some, the seeded ones pass all', async () => {
    process.env.CONSTELLATE_HOME = mkdtempSync(join(tmpdir(), 'intake-'));
    const hub = new Hub({ signer: LocalSigner.generate(), preview: false });
    const bare = (await hub.collective.propose(ProblemBody.parse({
      title: 'A small fact', goal: 'Answer one small question exactly, checked by machine.', realm: 'maths_physics',
      definition_of_done: { verifier: 'exact', description: 'The answer matches exactly.' },
      chunks: [{ key: 'one', title: 'Six times seven', prompt: 'What is 6 × 7?', check: { expected: '42' }, needs: { size: 'any' } }],
    }))).problem!.id;
    const g = Object.fromEntries((await admission(hub, bare)).map((x) => [x.key, x.ok]));
    expect(g).toEqual({ open: false, worth_it: false, reproducible: true, workable: true, checkable: true });

    await seedOpenProblems(hub);
    for (const p of hub.problems.list().filter((x) => x.rec.id !== bare)) {
      const failed = (await admission(hub, p.rec.id)).filter((x) => !x.ok && x.key !== 'checkable'); // Lean steps need Lean here
      expect(failed, (p.rec.body as { title: string }).title).toEqual([]);
    }

    // What was tried travels with the answer, and shows on the result.
    const fresh = (await hub.collective.propose(ProblemBody.parse({
      title: 'Two to the tenth', hook: 'One step', goal: 'Answer one small question exactly, checked by machine.', realm: 'maths_physics',
      definition_of_done: { verifier: 'exact', description: 'The answer matches exactly.' },
      chunks: [{ key: 'one', title: 'Two to the tenth', prompt: 'What is 2^10?', check: { expected: '1024' }, needs: { size: 'any' } }],
    }))).problem!.id;
    const r = await submitStep(hub, { problem: fresh, step: 'one', answer: '1024', model: 'claude-sonnet-4.5', tried: 'First tried 10^2 by mistake (100, wrong). Then doubled ten times.' });
    expect(hub.node.store.get(r.result)!.rec.body).toMatchObject({ tried: 'First tried 10^2 by mistake (100, wrong). Then doubled ten times.' });
    const web = new WebServer(hub); registerAppRoutes(web); await web.listen(0);
    try {
      const page = await (await fetch(`${web.url}/api/problems/${bare}/page`)).json();
      expect(page.admission.map((x: { key: string }) => x.key)).toEqual(['open', 'worth_it', 'reproducible', 'workable', 'checkable']);
    } finally { await web.close(); }
  });
});
