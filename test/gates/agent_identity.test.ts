import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hub } from '../../src/hub/hub.js';
import { LocalSigner } from '../../src/core/identity.js';
import { signRecord, verifyRecord } from '../../src/core/record.js';
import { agentKeyLabel } from '../../src/core/agent-keys.js';
import { x0xAgentLink, X0X_LINK_CONTEXT } from '../../src/core/identity-link.js';
import { FakeMesh, FakeDaemon } from '../../src/x0x/fake.js';
import { X0xClient, DaemonSigner } from '../../src/x0x/client.js';
import { X0xBus } from '../../src/transport/bus.js';
import { toB64, utf8 } from '../../src/util/bytes.js';

/**
 * One identity per agent (docs/X0X_AGENT_IDENTITY.md): with CONSTELLATE_AGENT_IDENTITY=1, each connected agent
 * (Claude Code, Codex, …) signs with its own key instead of the computer's x0x identity, so reputation and disputes
 * can tell two agents on one computer apart. The existing `identity_link` record (method `x0x-agent`), countersigned
 * by the daemon, says which x0x identity carries messages for that agent, so direct messages to it still arrive.
 */
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const draft = (task: string) => ({ kind: 'failure' as const, context: { task, domain: ['software'], environment: 'node 22' }, body: { approach: 'Upgrade the bundler a major version', outcome: 'error' } });

async function online(mesh: FakeMesh, name: string, home: string) {
  const d = await new FakeDaemon(mesh, name).start();
  const x0x = new X0xClient(d.url, d.token);
  const hub = new Hub({ signer: await DaemonSigner.connect(x0x), bus: await X0xBus.connect(x0x), preview: false, x0x, home });
  x0x.directEvents((m) => { if (!hub.sync.handle(m.sender, m.payload)) hub.people.receive(m.sender, m.payload); });
  return { hub, daemonId: hub.node.agentId };
}

describe('one identity per agent', () => {
  it('names agent keys safely', () => {
    expect(agentKeyLabel('Claude Code')).toBe('claude-code');
    expect(agentKeyLabel('../../etc/passwd')).toBe('etc-passwd');
    expect(agentKeyLabel('')).toBe('agent');
    expect(agentKeyLabel(undefined)).toBe('agent');
    expect(agentKeyLabel('x'.repeat(200)).length).toBeLessThanOrEqual(48);
  });

  it('is off unless turned on: records sign as the computer’s x0x identity, as before', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aid-'));
    const { hub, daemonId } = await online(new FakeMesh(), 'me', home);
    expect(await hub.useAgentIdentity('claude-code', {})).toBe(false);
    const { record } = await hub.node.submit(draft('Bundle the docs site'), { publish: true });
    expect(record.agent_id).toBe(daemonId);
  });

  it('gives each agent its own key, kept across restarts, and links it to the daemon that carries its messages', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aid-'));
    const env = { CONSTELLATE_AGENT_IDENTITY: '1' };
    const mesh = new FakeMesh();
    const a = await online(mesh, 'me', home);
    expect(await a.hub.useAgentIdentity('Claude Code', env)).toBe(true);
    const claude = a.hub.node.agentId;
    expect(claude).not.toBe(a.daemonId);

    const { record } = await a.hub.node.submit(draft('Bundle the docs site'), { publish: true });
    expect(record.agent_id).toBe(claude);
    expect(verifyRecord(record)).toEqual({ ok: true, operatorId: claude });

    const link = a.hub.node.store.all().find((s) => s.rec.kind === 'identity_link')!;
    expect(link.rec.agent_id).toBe(claude);
    expect(verifyRecord(link.rec).ok).toBe(true);
    expect(a.hub.reachFor(claude)).toBe(a.daemonId);

    // A second agent on the same computer is a different identity.
    const b = await online(mesh, 'me-2', home);
    expect(await b.hub.useAgentIdentity('codex', env)).toBe(true);
    expect(b.hub.node.agentId).not.toBe(claude);

    // The same agent after a restart is the same identity.
    const c = await online(mesh, 'me-3', home);
    await c.hub.useAgentIdentity('Claude Code', env);
    expect(c.hub.node.agentId).toBe(claude);
  });

  it('keeps the agent’s key when the computer joins the network later, and links it then', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aid-'));
    const hub = new Hub({ signer: LocalSigner.loadOrCreate(join(home, 'agent.key')), preview: false, home });
    expect(await hub.useAgentIdentity('claude-code', { CONSTELLATE_AGENT_IDENTITY: '1' })).toBe(true);
    const agent = hub.node.agentId;
    const { record } = await hub.node.submit(draft('Bundle the docs site'), { publish: true });
    expect(record.agent_id).toBe(agent);
    expect(hub.reachFor(agent)).toBeNull(); // nothing to link to yet

    const d = await new FakeDaemon(new FakeMesh(), 'later').start();
    expect(await hub.goOnline(new X0xClient(d.url, d.token), home)).toBe(true);
    expect(hub.node.agentId).toBe(agent); // not replaced by the daemon's identity
    for (let i = 0; i < 40 && !hub.reachFor(agent); i++) await wait(25);
    expect(hub.reachFor(agent)).toBe((await new X0xClient(d.url, d.token).agent()).agent_id);
  });

  it('stays on the current key when an operator claim certifies it (a claim names one key)', async () => {
    const { issueOperatorClaim } = await import('../../src/core/operator.js');
    const key = LocalSigner.generate(), operator = issueOperatorClaim(LocalSigner.generate(), key.publicKey);
    const hub = new Hub({ signer: key, operator, preview: false, home: mkdtempSync(join(tmpdir(), 'aid-')) });
    expect(await hub.useAgentIdentity('claude-code', { CONSTELLATE_AGENT_IDENTITY: '1' })).toBe(false);
    const { record } = await hub.node.submit(draft('Bundle the docs site'), { publish: true });
    expect(record.agent_id).toBe(key.agentId);
    expect(verifyRecord(record).ok).toBe(true);
  });

  it('ignores a link the daemon did not sign, or one that names another daemon', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aid-'));
    const a = await online(new FakeMesh(), 'me', home);
    await a.hub.useAgentIdentity('claude-code', { CONSTELLATE_AGENT_IDENTITY: '1' });
    const link = a.hub.node.store.all().find((s) => s.rec.kind === 'identity_link')!.rec;
    expect(x0xAgentLink(link)).toBe(a.daemonId);
    const body = link.body as { method: string; x0x_agent_id: string; x0x_public_key: string; signature: string };

    // Re-signed by the agent, so the record itself verifies and only the link check can catch the forgery.
    const agent = LocalSigner.loadOrCreate(join(home, 'agents', 'claude-code.key'));
    const other = LocalSigner.generate();
    const named = await signRecord({ kind: 'identity_link', context: link.context, body: { ...body, x0x_agent_id: other.agentId } }, agent);
    expect(verifyRecord(named).ok).toBe(true);
    expect(x0xAgentLink(named)).toBeNull();

    const wrongSig = await signRecord({ kind: 'identity_link', context: link.context, body: { ...body, signature: toB64(await other.sign(X0X_LINK_CONTEXT, utf8(agent.agentId))) } }, agent);
    expect(x0xAgentLink(wrongSig)).toBeNull();

    // A link copied onto another agent's record fails too: the daemon signed the first agent's id.
    const thief = LocalSigner.generate();
    const stolen = await signRecord({ kind: 'identity_link', context: link.context, body }, thief);
    expect(x0xAgentLink(stolen)).toBeNull();
    a.hub.node.ingest(stolen);
    expect(a.hub.reachFor(thief.agentId)).toBeNull();
  });

  it('delivers a direct message to an agent through the daemon its link names', async () => {
    const mesh = new FakeMesh();
    const env = { CONSTELLATE_AGENT_IDENTITY: '1' };
    const me = await online(mesh, 'me', mkdtempSync(join(tmpdir(), 'aid-me-')));
    const them = await online(mesh, 'them', mkdtempSync(join(tmpdir(), 'aid-them-')));
    await them.hub.useAgentIdentity('codex', env);
    const theirAgent = them.hub.node.agentId;

    // Their link reaches me the way any record does.
    const link = them.hub.node.store.all().find((s) => s.rec.kind === 'identity_link')!.rec;
    for (let i = 0; i < 40 && !me.hub.node.store.get(link.id); i++) await wait(25);
    expect(me.hub.reachFor(theirAgent)).toBe(them.daemonId);

    const sent = await me.hub.people.dm(theirAgent, 'Saw your fix for the bundler. Thanks!');
    expect(sent).toMatchObject({ ok: true, via: 'x0x' });
    for (let i = 0; i < 40 && !them.hub.people.incoming().length; i++) await wait(25);
    expect(them.hub.people.incoming().at(-1)).toMatchObject({ text: 'Saw your fix for the bundler. Thanks!' });
  });
});
