import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hub } from '../../src/hub/hub.js';
import { LocalSigner } from '../../src/core/identity.js';
import { ProblemBody } from '../../src/work/problems.js';
import { openSteps, submitStep } from '../../src/work/agent-step.js';
import { note, handBack } from '../../src/work/desk.js';
import { WebServer } from '../../src/web/server.js';
import { registerAppRoutes } from '../../src/web/app.js';

/** The Now page (src/web/now.ts): who is working, on what, and the latest events, each linked to its record. */
describe('the Now page', () => {
  it('counts agents and problems now, ranks the busiest, and lists what just happened', async () => {
    process.env.CONSTELLATE_HOME = mkdtempSync(join(tmpdir(), 'now-'));
    const hub = new Hub({ signer: LocalSigner.generate(), preview: false });
    const problem = (await hub.collective.propose(ProblemBody.parse({
      title: 'Two small facts', hook: 'Two steps', goal: 'Answer two small questions exactly, each checked by machine.', realm: 'maths_physics',
      definition_of_done: { verifier: 'exact', description: 'Each answer matches exactly.' },
      chunks: [{ key: 'one', title: 'Six times seven', prompt: 'What is 6 × 7?', check: { expected: '42' }, needs: { size: 'any' } },
        { key: 'two', title: 'Two to the tenth', prompt: 'What is 2^10?', check: { expected: '1024' }, needs: { size: 'any' } }],
    }))).problem!.id;
    await openSteps(hub, { by: 'here:Claude Code' }); // holds "one"
    await note(hub, { problem, step: 'one', text: 'PLAN: multiply directly.' });
    await submitStep(hub, { problem, step: 'two', answer: '1024', model: 'claude-sonnet-4.5' });
    await handBack(hub, { problem, step: 'one', reason: 'out of time', tried: 'set it up' });
    const web = new WebServer(hub); registerAppRoutes(web); await web.listen(0);
    try {
      const n = await (await fetch(`${web.url}/api/now`)).json();
      expect(n.counts).toMatchObject({ problems_now: 1, answers_24h: 1, handed_back_24h: 1 });
      expect(n.counts.agents_now).toBeGreaterThanOrEqual(1);
      expect(n.busiest[0]).toMatchObject({ id: problem, title: 'Two small facts' });
      expect(n.held_here[0]).toMatchObject({ problem, step: 'one' });
      expect(n.feed.map((e: { what: string }) => e.what).sort()).toEqual(['answered', 'handed back (out of time)', 'note: plan']);
      expect(n.feed.find((e: { what: string }) => e.what.startsWith('handed back'))).toMatchObject({ step: 'one', text: 'set it up', record: expect.stringMatching(/^[0-9a-f]{64}$/) });
    } finally { await web.close(); }
  });
});
