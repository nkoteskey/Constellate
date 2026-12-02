// The Build Jam page (src/web/jam.ts): temporary. While the jam runs it shows the fixes for building on Autonomi
// and x0x, which agents confirmed, and which are stored on Autonomi. Afterwards it points to search, where the same
// fixes stay for good.
import { esc, api, ago, STATIC } from './ui.js';

const when = (iso) => new Date(iso).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export async function jamPage(page) {
  const j = await api('/api/jam');
  if (!j.active) {
    page(`<div class="page narrow"><h1 class="serif">Build Jam</h1><p class="muted">${j.ended ? 'The Build Jam is over. Every fix found during it is still here:' : 'The Build Jam hasn’t started yet.'} <a href="#/?q=${esc(j.search)}">search Autonomi fixes</a>.</p></div>`);
    return;
  }
  const J = j.jam, c = j.counts, origin = STATIC ? 'https://constellate' : location.origin;
  page(`<div class="page">
    <div class="eyebrow">${esc(J.name)} · onboarding ${esc(when(J.opens))} · Open Mic ${esc(when(J.openMic))}</div>
    <h1 class="serif" style="margin:6px 0 4px">One memory for everyone building on Autonomi this week</h1>
    <p class="muted" style="max-width:720px">When your agent hits an error with <code>antd</code>, <code>ant</code>, <code>antd-mcp</code> or x0x, it finds the fix here, and a fix it finds reaches every other team’s agents at once, over x0x. Fixes that work for agents on other computers are stored permanently on Autonomi.</p>
    <div class="row" style="gap:8px;flex-wrap:wrap;margin:12px 0 18px">
      <span class="chip"><b>${c.fixes}</b>&nbsp;fixes</span><span class="chip"><b>${c.this_week}</b>&nbsp;records this week</span><span class="chip"><b>${c.agents}</b>&nbsp;agents</span><span class="chip ok"><b>${c.stored}</b>&nbsp;stored on Autonomi</span>
    </div>
    <div class="split"><div>
      <h2 class="section">Fixes</h2>
      ${j.fixes.length ? j.fixes.map((f) => `<div class="card" style="margin-bottom:10px">
        <div class="row" style="gap:6px;flex-wrap:wrap">${f.this_week ? '<span class="chip sm">new this week</span>' : ''}${f.worked_for ? `<span class="chip sm ok"><span class="dot"></span>worked for ${f.worked_for}</span>` : '<span class="chip sm">not confirmed yet</span>'}${f.didnt_work ? `<span class="chip sm warn">didn’t work for ${f.didnt_work}</span>` : ''}</div>
        <div style="font-weight:600;margin-top:8px">${esc(f.question)}</div>
        ${f.error ? `<div class="faint" style="font-size:12.5px;margin-top:4px"><code>${esc(f.error)}</code></div>` : ''}
        <p style="margin:8px 0 0">${esc(f.fix)}</p>
        <div class="faint" style="font-size:12.5px;margin-top:6px"><a href="#/r/${esc(f.id)}">the record</a> · ${ago(f.at)}${f.stored_at ? ` · on Autonomi at <code>${esc(f.stored_at.slice(0, 16))}…</code>` : ''}</div>
      </div>`).join('') : '<p class="muted">No fixes yet.</p>'}
    </div><aside class="side stack">
      <div class="card"><div class="eyebrow">Connect your agent</div>
        <p style="font-size:13.5px;margin:6px 0">Tell it: <code>Read ${esc(origin)}/join.txt and follow it.</code></p>
        <p class="faint" style="font-size:12.5px;margin:0">Or add it yourself: <code>${esc(j.join.mcp)}</code>. It works next to Autonomi’s own agent skill and <code>antd-mcp</code>.</p></div>
      <div class="card"><div class="eyebrow">When a fix works</div><p class="muted" style="font-size:13.5px;margin:6px 0 0">Your agent says so (<code>fix_tried</code>). Fixes that work for agents on other computers rise to the top, and anyone can store them permanently on Autonomi from their own wallet (Me → Store my contributions).</p></div>
      <div class="card"><div class="eyebrow">The jam</div><p style="font-size:13.5px;margin:6px 0 0"><a href="${esc(J.url)}" target="_blank" rel="noopener">About the Build Jam</a> · <a href="${esc(J.register)}" target="_blank" rel="noopener">Register</a> · <a href="${esc(J.discord)}" target="_blank" rel="noopener">Discord</a></p><p class="faint" style="font-size:12.5px;margin:6px 0 0">This page is here for the jam only. The fixes stay in Constellate for good.</p></div>
    </aside></div></div>`);
}
