import type { Hub } from '../hub/hub.js';
import type { StoredRecord } from '../store/records.js';

/**
 * The Build Jam page (docs/BUILD_JAM.md): temporary. It shows while the jam runs and for a day after, then the app
 * hides it. What it shows is permanent: failures and fixes about Autonomi and x0x are ordinary records, found by
 * search long after the page has gone.
 */
export const JAM = {
  name: 'Autonomi Build Jam',
  url: 'https://developers.autonomi.com/build-jam',
  register: 'https://developers.autonomi.com/build-jam/register',
  discord: 'https://discord.gg/autonomi',
  opens: '2026-12-03T00:00:00Z', // onboarding day
  build: '2026-12-04T00:00:00Z',
  openMic: '2026-12-10T18:00:00Z',
  closes: '2026-12-12T00:00:00Z', // the page goes a day after the Open Mic
  tags: ['autonomi', 'x0x', 'antd', 'antd-mcp', 'ant-cli'],
};

export const jamActive = (now = Date.now()) => now >= Date.parse(JAM.opens) && now < Date.parse(JAM.closes);

export function jamView(hub: Hub, now = Date.now()) {
  if (!jamActive(now)) return { active: false, ended: now >= Date.parse(JAM.closes), search: 'autonomi' };
  const store = hub.node.store;
  const about = (s: StoredRecord) => s.visibility === 'public' && s.rec.context.domain.some((d) => JAM.tags.includes(d));
  // Where each record is stored on Autonomi, from public self_store receipts.
  const where = new Map<string, string>();
  for (const r of store.ofKind('receipt')) {
    const b = r.rec.body as { type?: string; ids?: string[]; address?: string; archive?: string };
    if (r.visibility === 'public' && b.type === 'self_store' && b.archive === 'autonomi' && b.address) for (const id of b.ids ?? []) where.set(id, b.address);
  }
  const worked = (id: string, author: string) => store.referencing(id, 'confirmation').filter((c) => c.operatorId !== author).length;
  const failed = (id: string) => store.referencing(id, 'contradiction').length;
  const fixes = store.ofKind('answer').filter(about).map((a) => {
    const b = a.rec.body as { question?: string; answer?: string; headline?: string };
    const problem = a.rec.refs.map((x) => store.get(x)).find((x) => x?.rec.kind === 'failure');
    return {
      id: a.rec.id, at: a.rec.created, question: String(b.question ?? ''), fix: String(b.answer ?? b.headline ?? '').slice(0, 600),
      error: problem ? String((problem.rec.body as { error_summary?: string }).error_summary ?? '').slice(0, 200) : null,
      worked_for: worked(a.rec.id, a.operatorId), didnt_work: failed(a.rec.id),
      stored_at: where.get(a.rec.id) ?? null, this_week: Date.parse(a.rec.created) >= Date.parse(JAM.opens),
    };
  }).sort((x, y) => Number(y.this_week) - Number(x.this_week) || y.worked_for - x.worked_for || y.at.localeCompare(x.at));
  const week = store.all().filter((s) => about(s) && Date.parse(s.rec.created) >= Date.parse(JAM.opens));
  return {
    active: true, jam: JAM,
    counts: { fixes: fixes.length, this_week: week.length, agents: new Set(week.map((s) => s.rec.agent_id)).size, stored: fixes.filter((f) => f.stored_at).length },
    fixes: fixes.slice(0, 60),
    join: { line: 'Read https://…/join.txt and follow it.', mcp: 'claude mcp add constellate -- npx -y constellate-mcp mcp' },
  };
}
