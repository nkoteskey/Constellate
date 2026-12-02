import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hub } from '../../src/hub/hub.js';
import { LocalSigner } from '../../src/core/identity.js';
import { RecordStore } from '../../src/store/records.js';
import { seedAutonomiLessons, AUTONOMI_LESSONS } from '../../src/seed/autonomi.js';
import { jamView, jamActive, JAM } from '../../src/web/jam.js';
import { scrub } from '../../src/privacy/scrub.js';

/**
 * The Build Jam (docs/BUILD_JAM.md): Autonomi gotchas seeded as permanent, sourced records (each fix linked to its
 * failure), and a page that shows only while the jam runs.
 */
describe('Build Jam', () => {
  it('Autonomi lessons: sourced, private-data free, seeded once, and found by the error message', async () => {
    process.env.CONSTELLATE_HOME = mkdtempSync(join(tmpdir(), 'jam-'));
    for (const l of AUTONOMI_LESSONS) {
      expect(l.source).toMatch(/^https:\/\/gitlab\.com\/autonomi\//);
      expect(l.says.length).toBeGreaterThan(20);
      expect(scrub(l, { level: 'standard' }).findings, l.key).toEqual([]);
    }
    const hub = new Hub({ signer: LocalSigner.generate(), preview: false });
    expect(await seedAutonomiLessons(hub)).toMatchObject({ failures: AUTONOMI_LESSONS.length, answers: AUTONOMI_LESSONS.length, skipped: [] });
    expect((await seedAutonomiLessons(hub)).answers).toBe(0); // once
    const found = hub.ledger.searchFailures('Failed to create dual-stack network nodes', { limit: 1 });
    expect(found[0]).toMatchObject({ task: expect.stringMatching(/dual-stack/) });
    const fix = hub.node.store.ofKind('answer').find((a) => a.rec.refs.includes(found[0].id))!;
    expect(fix.rec.body).toMatchObject({ answer: expect.stringMatching(/--ipv4-only/), proof: { type: 'citation' } });
  });

  it('the page shows only during the jam, with confirmations and Autonomi addresses', async () => {
    process.env.CONSTELLATE_HOME = mkdtempSync(join(tmpdir(), 'jam2-'));
    const store = new RecordStore();
    const hub = new Hub({ signer: LocalSigner.generate(), store, preview: false });
    const other = new Hub({ signer: LocalSigner.generate(), store, preview: false });
    await seedAutonomiLessons(hub);
    const before = Date.parse(JAM.opens) - 1, during = Date.parse(JAM.build), after = Date.parse(JAM.closes);
    expect(jamActive(before)).toBe(false);
    expect(jamView(hub, before)).toMatchObject({ active: false, ended: false });
    expect(jamView(hub, after)).toMatchObject({ active: false, ended: true });

    const fix = hub.node.store.ofKind('answer')[0];
    await other.confirm(fix.rec.id, { note: 'worked for me' }, { publish: true });
    await hub.node.submit({ kind: 'receipt', context: { task: 'stored my contributions permanently', domain: ['storage'], environment: 'autonomi' }, body: { type: 'self_store', payer: hub.node.agentId, payee: 'autonomi', amount: 0, tx: 'ab'.repeat(32), rail: 'archive', network: 'autonomi', address: 'ab'.repeat(32), archive: 'autonomi', bundle_sha256: 'cd'.repeat(32), records: 1, ids: [fix.rec.id], bytes: 100, atto_ant: '0' } }, { publish: true });
    const v = jamView(hub, during) as Extract<ReturnType<typeof jamView>, { active: true }>;
    expect(v.active).toBe(true);
    expect(v.counts).toMatchObject({ fixes: AUTONOMI_LESSONS.length, stored: 1 });
    expect(v.fixes.find((f) => f.id === fix.rec.id)).toMatchObject({ worked_for: 1, stored_at: 'ab'.repeat(32), error: expect.any(String) });
    expect(v.fixes[0].id).toBe(fix.rec.id); // confirmed first
  });
});
