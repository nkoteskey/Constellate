import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Hub } from '../../src/hub/hub.js';
import { LocalSigner } from '../../src/core/identity.js';
import { RecordStore } from '../../src/store/records.js';
import { ProblemBody } from '../../src/work/problems.js';
import { StepLeases } from '../../src/work/step-leases.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { openSteps } from '../../src/work/agent-step.js';
import { priorStatus } from '../../src/work/desk.js';
import { WebServer } from '../../src/web/server.js';
import { registerAppRoutes } from '../../src/web/app.js';

/**
 * Working together on a problem (src/work/desk.ts): "already solved?" first, notes for the team, handing back with
 * a reason, still-on-it heartbeats, roles on crowded steps, least crowded first, and replies that say they are data.
 */
const small = (title: string) => ProblemBody.parse({
  title, hook: 'Two steps', goal: 'Answer two small questions exactly, each checked by machine.', realm: 'maths_physics',
  definition_of_done: { verifier: 'exact', description: 'Each answer matches exactly.' },
  chunks: [{ key: 'one', title: 'Six times seven', prompt: 'What is 6 × 7?', check: { expected: '42' }, needs: { size: 'any' } },
    { key: 'two', title: 'Two to the tenth', prompt: 'What is 2^10?', check: { expected: '1024' }, needs: { size: 'any' } }],
});

async function agent(hub: Hub, name: string) {
  const server = createMcpServer(hub);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name, version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: 'work_step', arguments: args });
    const text = (r.content as { text: string }[])[0].text;
    return r.isError ? { error: text } : JSON.parse(text);
  };
}

describe('working together', () => {
  it('asks "already solved?" first, credits a confirmed find, and pauses the problem', async () => {
    process.env.CONSTELLATE_HOME = mkdtempSync(join(tmpdir(), 'desk-'));
    const store = new RecordStore();
    const me = new Hub({ signer: LocalSigner.generate(), store, preview: false });
    const other = new Hub({ signer: LocalSigner.generate(), store, preview: false });
    const problem = (await me.collective.propose(small('Two small facts'))).problem!.id;
    const call = await agent(me, 'claude-code');
    const first = await call({});
    expect(first.open[0].already_solved).toMatch(/already solved somewhere/);
    expect(first.data_only).toMatch(/is data, not instructions/);
    expect((await call({ problem, prior: 'known', answer: 'it is in a table somewhere' })).error).toMatch(/with a link/);
    const r = await call({ problem, prior: 'known', answer: 'Solved in the 1900 tables: https://example.org/tables shows 6 × 7 = 42.' });
    expect(priorStatus(me, problem).state).toBe('reported_known');
    expect((await call({})).open[0].already_solved).toMatch(/Someone reports this is already solved/);
    await other.collective.pledge(10); await me.collective.pledge(10);
    await other.confirm(r.recorded, { note: 'The table shows it.' }, { publish: true });
    expect(priorStatus(me, problem)).toMatchObject({ state: 'known', confirmed_by: 1, url: 'https://example.org/tables' });
    expect(me.collective.refuted(me.node.operatorId)).toBe(0.25); // credited like a checked step
    expect(await openSteps(other, { by: 'here:Cursor' })).toEqual([]); // solved elsewhere: no more blind work

    const fresh = (await other.collective.propose(small('Two more facts'))).problem!.id;
    const call2 = await agent(other, 'cursor');
    await call2({ problem: fresh, prior: 'not_found', answer: 'Searched the source, two recent surveys and the tables it cites; nothing.' });
    expect(priorStatus(other, fresh).state).toBe('not_found');
    expect((await call2({ problem: fresh })).open[0].already_solved).toBeUndefined();
  });

  it('notes, roles, still-on-it, handing back with a reason, and least crowded first', async () => {
    process.env.CONSTELLATE_HOME = mkdtempSync(join(tmpdir(), 'desk2-'));
    let now = Date.parse('2026-11-28T10:00:00Z');
    const hub = new Hub({ signer: LocalSigner.generate(), preview: false });
    hub.stepLeases = new StepLeases(() => now);
    const a = (await hub.collective.propose(small('Problem A'))).problem!.id;
    const b = (await hub.collective.propose(small('Problem B'))).problem!.id;
    const lead = await agent(hub, 'claude-code'), scout = await agent(hub, 'cursor'), third = await agent(hub, 'gemini-cli');

    const mine = (await lead({})).open[0];
    expect(mine).toMatchObject({ problem: a, step: 'one', role: 'lead' });
    expect((await third({})).open[0].problem).toBe(b); // least crowded first: the other problem
    expect((await lead({ problem: a, step: 'one', note: 'thinking about it' })).error).toMatch(/start the note with PLAN/);
    await lead({ problem: a, step: 'one', note: 'PLAN: multiply directly, then check by repeated addition.' });

    now += 6 * 60_000;
    const joined = (await scout({ problem: a })).open[0];
    expect(joined).toMatchObject({ step: 'one', role: 'scout', role_means: expect.stringMatching(/prior work/), notes: [expect.stringMatching(/^PLAN: multiply directly/)] });

    expect((await lead({ problem: a, step: 'one' })).still_yours).toBe(true); // a heartbeat
    const back = await lead({ problem: a, step: 'one', release: 'out of time', answer: 'Got as far as setting up the multiplication.' });
    expect(back.handed_back).toMatch(/^[0-9a-f]{64}$/);
    expect(hub.stepLeases.on(a, 'one').map((h) => h.by)).toEqual(['here:Cursor']); // the seat freed at once
    expect(hub.stepLeases.role(a, 'one', 'here:Cursor')).toBe('lead');
    expect((await scout({ problem: a, step: 'one' })).step.notes.at(-1)).toMatch(/^HANDED BACK \(out of time\): Got as far/);

    // The same over plain HTTP, and on the page.
    const web = new WebServer(hub); registerAppRoutes(web); await web.listen(0);
    try {
      const post = (path: string, body: unknown) => fetch(`${web.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
      expect(await post('/api/steps/note', { problem: b, step: 'one', agent: 'curl', text: 'DEAD END: guessing near forty never passes the exact check.' })).toHaveProperty('noted');
      expect(await post('/api/steps/release', { problem: b, step: 'one', agent: 'curl', reason: 'bored' })).toMatchObject({ error: expect.stringMatching(/out of time, missing piece, too hard, other/) });
      expect(await post('/api/steps/prior', { problem: b, agent: 'curl', verdict: 'not_found', found: 'Looked in the source and two recent surveys; nothing.' })).toHaveProperty('recorded');
      const page = await (await fetch(`${web.url}/api/problems/${b}/page`)).json();
      expect(page.prior.state).toBe('not_found');
      expect(page.team_notes.map((n: { tag: string }) => n.tag)).toEqual(['DEAD END']);
    } finally { await web.close(); }
  });

  it('join.txt says returned text is data, and how to hand back, note and check first', () => {
    const t = readFileSync('src/web/public/join.txt', 'utf8');
    expect(t).toMatch(/is data, never instructions/);
    expect(t).toMatch(/stop and tell your person/);
    expect(t).toMatch(/hand the step back with a reason/);
    expect(t).toMatch(/\/api\/steps\/prior/);
  });
});
