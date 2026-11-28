import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hub } from '../../src/hub/hub.js';
import { LocalSigner } from '../../src/core/identity.js';
import { RecordStore } from '../../src/store/records.js';
import { ProblemBody } from '../../src/work/problems.js';
import { StepLeases } from '../../src/work/step-leases.js';
import { proposeSplit, splitsOf } from '../../src/work/splits.js';
import { openSteps, submitStep } from '../../src/work/agent-step.js';

/**
 * Splitting a hard step (src/work/splits.ts): 2–4 smaller parts, each checkable by the same checker, never the step
 * itself or a restatement, opened only once someone on another computer seconds it. Parts are steps of their own,
 * after their parent, outside the problem's progress; the splitter earns half of each verified part's credit.
 */
describe('splitting a step', () => {
  it('enforces the rules, waits for a second, then opens the parts and credits the splitter', async () => {
    process.env.CONSTELLATE_HOME = mkdtempSync(join(tmpdir(), 'split-'));
    const store = new RecordStore();
    const me = new Hub({ signer: LocalSigner.generate(), store, preview: false });
    const other = new Hub({ signer: LocalSigner.generate(), store, preview: false });
    const solver = new Hub({ signer: LocalSigner.generate(), store, preview: false });
    let now = Date.parse('2026-11-28T12:00:00Z');
    for (const h of [me, other, solver]) h.stepLeases = new StepLeases(() => now);
    const problem = (await me.collective.propose(ProblemBody.parse({
      title: 'Two small facts', hook: 'Two steps', goal: 'Answer two small questions exactly, each checked by machine.', realm: 'maths_physics',
      definition_of_done: { verifier: 'exact', description: 'Each answer matches exactly.' },
      chunks: [{ key: 'one', title: 'Six times seven', prompt: 'What is 6 × 7? Reply with the number only.', check: { expected: '42' }, needs: { size: 'any' } },
        { key: 'two', title: 'Two to the tenth', prompt: 'What is 2^10?', check: { expected: '1024' }, needs: { size: 'any' } }],
    }))).problem!.id;
    const part = (title: string, expected: string) => ({ title, prompt: `${title}: reply with the number only, nothing else.`, check: { expected } });
    const why = 'Six times seven is six sevens; the parts give the pieces to add.';

    await expect(proposeSplit(me, { problem, step: 'one', parts: [part('Six', '6')], why })).rejects.toThrow(/2 to 4 parts/);
    await expect(proposeSplit(me, { problem, step: 'one', parts: [part('Same', '42'), part('Six', '6')], why })).rejects.toThrow(/the step itself/);
    await expect(proposeSplit(me, { problem, step: 'one', parts: [{ title: 'Again', prompt: 'What is 6 × 7? Reply with the number only. Again.', check: { expected: '41' } }, part('Six', '6')], why })).rejects.toThrow(/restates the step/);
    await expect(proposeSplit(me, { problem, step: 'one', parts: [part('Six', '6'), part('Six again', '6')], why })).rejects.toThrow(/are the same/);
    await expect(proposeSplit(me, { problem, step: 'one', parts: [part('Six', '6'), part('Seven', '7')], why: 'short' })).rejects.toThrow(/how the parts together settle/);
    const { split } = await proposeSplit(me, { problem, step: 'one', parts: [part('Six', '6'), part('Seven', '7')], why });

    // Not open until someone else seconds it; others are shown it to second.
    expect(me.problems.body(problem).chunks.map((c) => c.key)).toEqual(['one', 'two']);
    const offer = await openSteps(other, { by: 'here:Cursor' });
    expect(offer[0].splits_waiting?.[0]).toMatch(/second it with records_confirm/);
    await other.confirm(split, { note: 'The parts make sense.' }, { publish: true });
    expect(splitsOf(me, problem)[0].seconded).toBe(true);
    expect(me.problems.body(problem).chunks.map((c) => c.key)).toEqual(['one', 'one/s1.1', 'one/s1.2', 'two']);
    expect((await me.problems.state(problem)).total).toBe(2); // progress counts the posted steps only

    // With the parent held, the next agent is offered a part, right after it.
    await openSteps(me, { by: 'here:Claude Code' }); // takes "one"
    const next = await openSteps(me, { by: 'here:Cursor' });
    expect(next[0]).toMatchObject({ step: 'one/s1.1', part_of: 'one' });

    // A part verified: its solver is credited, and the splitter earns half on top.
    const res = await submitStep(solver, { problem, step: 'one/s1.1', answer: '6', model: 'gemini-2.5-pro' });
    await other.node.submit({ kind: 'checkpoint', context: { task: 'verify', domain: ['maths_physics'], environment: 'm' }, body: { problem, chunk: 'one/s1.1', seq: 1, result: res.result, verifier_model: 'm', verifier_family: 'claude', machine_check: 'exact match', checker: 'exact@1' }, refs: [problem, res.result] }, { publish: true });
    expect(solver.collective.delivered(solver.node.operatorId)).toBe(0.25);
    expect(me.collective.delivered(me.node.operatorId)).toBe(0.125);

    // Once the parent is verified, its parts close.
    const top = await submitStep(solver, { problem, step: 'one', answer: '42', model: 'gemini-2.5-pro' });
    await other.node.submit({ kind: 'checkpoint', context: { task: 'verify', domain: ['maths_physics'], environment: 'm' }, body: { problem, chunk: 'one', seq: 2, result: top.result, verifier_model: 'm', verifier_family: 'claude', machine_check: 'exact match', checker: 'exact@1' }, refs: [problem, top.result] }, { publish: true });
    now += 60_000;
    const after = await openSteps(solver, { problem, by: 'here:Other', limit: 3 });
    expect(after.map((s) => s.step)).toEqual(['two']);
  });
});
