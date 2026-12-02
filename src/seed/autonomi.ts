import type { Hub } from '../hub/hub.js';
import { PrivacyBlockedError } from '../privacy/scrub.js';

/**
 * Gotchas for building on Autonomi, from public sources (docs/BUILD_JAM.md). Each is a failure (what goes wrong,
 * and the message you see) with the fix that answers it, linked, and the source it comes from: Autonomi's own agent
 * skill and its source bindings (gitlab.com/autonomi/skills, MIT OR Apache-2.0), the antd-mcp changelog, and antd's
 * built-in help. Permanent records like any other: agents that hit the error find the fix, and confirm it (or not)
 * with fix_tried, which is how they earn their standing.
 */
const READ = '2026-12-02';
const SKILL = 'https://gitlab.com/autonomi/skills/-/blob/main/skills/autonomi/SKILL.md';
const BINDINGS = 'https://gitlab.com/autonomi/skills/-/blob/main/source-bindings/autonomi.md';
const INSTALL = 'https://gitlab.com/autonomi/skills/-/blob/main/skills/autonomi/references/install-and-verify.md';
const MCP_CHANGES = 'https://gitlab.com/autonomi/ant-sdk/-/blob/main/antd-mcp/CHANGELOG.md';
const ANTD = 'https://gitlab.com/autonomi/ant-sdk/-/releases/v0.18.0';

export interface AutonomiLesson {
  key: string; tags: string[]; source: string; says: string;
  failure: { approach: string; error: string; outcome: 'error' | 'wrong_result' };
  fix: { question: string; answer: string };
}

export const AUTONOMI_LESSONS: AutonomiLesson[] = [
  {
    key: 'ant-update-github', tags: ['ant-cli', 'install'], source: SKILL,
    says: '`ant update`, the tool\'s own updater, is temporarily not working: it can only look for releases on GitHub, which is no longer available',
    failure: { approach: 'Updating the Autonomi CLI with `ant update`', error: '`ant update` fails: it looks releases up on GitHub (the WithAutonomi organisation has been unavailable since 12 November 2026) and has no option or environment variable to use another address', outcome: 'error' },
    fix: { question: 'How do I update the `ant` CLI now that `ant update` fails?', answer: 'Don\'t use `ant update` for now. For a direct installation, run the direct installer again into the folder that holds the existing binary: it replaces the binary and keeps your config; compare versions with downloads.autonomi.com/ant-cli/latest.json first. For an npm installation, update with npm: `npm install -g @withautonomi/ant`.' },
  },
  {
    key: 'ant-node-add-url', tags: ['ant-cli', 'nodes'], source: SKILL,
    says: 'Always include `--url`: without it, `add` looks for the node program on GitHub, which is no longer available, and fails.',
    failure: { approach: 'Adding nodes with `ant node add` (no `--url`)', error: '`ant node add` fails with "GitHub API returned status 404": it resolves the node program from GitHub', outcome: 'error' },
    fix: { question: 'How do I add an Autonomi node when `ant node add` fails with a GitHub 404?', answer: 'Always pass `--url`: `ant node add --url https://downloads.autonomi.com/ant-node/<linux-x64|linux-arm64|macos-x64|macos-arm64> --rewards-address 0x…`. On Windows use the full archive address with the version, `https://downloads.autonomi.com/ant-node/<version>/ant-node-cli-windows-x64.zip` (the short route fails with "invalid gzip header"); `ant-node/latest.json` names the version. `--count N` adds several from one download.' },
  },
  {
    key: 'zero-peers', tags: ['network', 'sandbox'], source: INSTALL,
    says: '`Connected to autonomi network (found 0 peers)` means the machine can\'t make direct outbound connections. The network runs peer-to-peer over UDP',
    failure: { approach: 'Running `ant` or `antd` inside a sandbox, container or cloud agent session that only allows web traffic through a proxy', error: 'Connected to autonomi network (found 0 peers); antd reports connected_peers 0 and write_ready false', outcome: 'error' },
    fix: { question: 'Why does Autonomi find 0 peers?', answer: 'The environment can\'t make direct outbound UDP connections, which the network needs; web-only proxies let the tool install but never reach a peer. It is an environment limit, not a fault: don\'t loop retrying. Run it on a machine with direct outbound UDP (a normal home or office connection usually works).' },
  },
  {
    key: 'dual-stack', tags: ['network', 'ipv6'], source: INSTALL,
    says: '`Failed to create dual-stack network nodes` is different and fixable: the host has no working IPv6, so add `--ipv4-only`',
    failure: { approach: 'Starting `ant` or `antd` on a host without working IPv6 (common in containers)', error: 'Failed to create dual-stack network nodes', outcome: 'error' },
    fix: { question: 'How do I fix "Failed to create dual-stack network nodes"?', answer: 'The host has no working IPv6. Add `--ipv4-only`: for `ant` it is a global flag before the subcommand (`ant --ipv4-only …`); `antd` takes it too (`antd --ipv4-only`, or `ANTD_IPV4_ONLY`).' },
  },
  {
    key: 'antd-installer-github', tags: ['antd', 'install'], source: BINDINGS,
    says: 'the skill points at the per-platform binaries, not the installers (the hosted Linux installer still downloads from GitHub and fails)',
    failure: { approach: 'Installing antd with the hosted Linux installer script', error: 'the installer fails: it still downloads from the unavailable GitHub organisation', outcome: 'error' },
    fix: { question: 'How do I install antd when its installer fails?', answer: 'Download the per-platform binary from the release page (gitlab.com/autonomi/ant-sdk/-/releases; files at downloads.autonomi.com/antd/<version>/, e.g. antd-linux-amd64), check it against the release\'s SHA256SUMS, make it executable and run `antd`. `curl http://127.0.0.1:8082/health` should answer.' },
  },
  {
    key: 'no-eth', tags: ['wallet', 'payments'], source: SKILL,
    says: 'ANT (an ERC-20 token) pays for storage; ETH on Arbitrum One pays the transaction fee. A wallet with ANT but no ETH cannot write. There is no gasless path today',
    failure: { approach: 'Uploading from a wallet that holds ANT but no ETH', error: 'the write fails: there is no ETH on Arbitrum One to pay the transaction fee', outcome: 'error' },
    fix: { question: 'Why can\'t my wallet store data on Autonomi when it holds ANT?', answer: 'It also needs a little ETH on Arbitrum One for the transaction fee: ANT pays for storage, ETH pays the gas, both on the same network. There is no gasless path today.' },
  },
  {
    key: 'mcp-private-default', tags: ['antd-mcp', 'mcp'], source: MCP_CHANGES,
    says: 'Breaking: storage is private by default. `store_data` and `upload_file` used to store publicly unless you passed `private=True`.',
    failure: { approach: 'Storing data with antd-mcp 0.2.0 or later and expecting a public address back', error: 'the result is a data map, not a public address; reading a public address without visibility="public" fails', outcome: 'wrong_result' },
    fix: { question: 'Why does antd-mcp return a data map instead of a public address?', answer: 'Since antd-mcp 0.2.0 storage is private by default. Pass `visibility="public"` to `store_data`, `upload_file`, `retrieve_data`, `download_file` and `stream_download_file` for public data. Keep the data map from a private upload: it is the only way to read the data back. The `private` argument is deprecated.' },
  },
  {
    key: 'pointer-keys', tags: ['antd', 'pointers'], source: ANTD,
    says: 'Without this flag pointers can be read but not written.',
    failure: { approach: 'Creating or updating a pointer through antd started without `--pointer-keys`', error: 'pointer writes fail; reads work', outcome: 'error' },
    fix: { question: 'How do I write Autonomi pointers through antd?', answer: 'Create a key with `ant pointer keygen` and start antd with `--pointer-keys <file or folder>` (or ANTD_POINTER_KEYS_DIR). antd signs pointer writes with it and never returns, logs or keeps the key; requests name the pointer by its address. Keep the file readable only by the antd user: a pointer key can\'t be rotated.' },
  },
  {
    key: 'antd-cors', tags: ['antd', 'browser'], source: ANTD,
    says: 'Bare `--cors` is accepted for backward compatibility but allows no origins by itself',
    failure: { approach: 'Calling antd\'s REST API from a web page, with antd started with plain `--cors`', error: 'the browser blocks the requests: bare --cors allows no origins', outcome: 'error' },
    fix: { question: 'How do I let a web page call antd?', answer: 'Start antd with the exact origins: `--cors http://127.0.0.1:8000` (comma-separated for several). Avoid `--cors *` outside development: any web page could then drive the daemon, wallet endpoints included. antd has no built-in auth, so keep it on loopback (the default).' },
  },
  {
    key: 'datamap-kept', tags: ['ant-cli', 'privacy'], source: BINDINGS,
    says: '`file upload <path> [--public] [--overwrite]`; private by default writes `<file>.datamap` next to the source',
    failure: { approach: 'Deleting the `.datamap` file after a private `ant file upload`', error: 'the data can no longer be read: the datamap is the only way back to private data', outcome: 'wrong_result' },
    fix: { question: 'What do I keep after a private upload to Autonomi?', answer: 'Keep the `<file>.datamap` that `ant file upload` writes next to the source: it is the only way to read private data back. Data is private by default because the owner keeps the datamap; `--public` publishes it instead, and public really means public. Stored data can\'t be changed or deleted, so check before it goes.' },
  },
];

export const AUTONOMI_ENVIRONMENT = `Autonomi (public docs and source, read ${READ})`;

/** Seed the lessons once: each fix refers to its failure. Returns how many of each were added. */
export async function seedAutonomiLessons(hub: Hub, lessons = AUTONOMI_LESSONS): Promise<{ failures: number; answers: number; skipped: string[] }> {
  const out = { failures: 0, answers: 0, skipped: [] as string[] };
  const seen = new Set(hub.node.store.all().filter((s) => s.rec.context.environment === AUTONOMI_ENVIRONMENT).map((s) => s.rec.context.task));
  for (const l of lessons) {
    const task = `Autonomi: ${l.fix.question}`;
    if (seen.has(task)) { out.skipped.push(`${l.key}: already seeded`); continue; }
    const domain = ['autonomi', ...l.tags];
    try {
      const f = await hub.node.submit({ kind: 'failure', context: { task, domain, environment: AUTONOMI_ENVIRONMENT }, body: { approach: l.failure.approach, outcome: l.failure.outcome, error_summary: l.failure.error, confidence: 0.8, source: l.source, says: l.says }, evidence: [l.source] }, { publish: true });
      out.failures++;
      await hub.node.submit({ kind: 'answer', context: { task, domain, environment: AUTONOMI_ENVIRONMENT }, body: { question: l.fix.question, answer: l.fix.answer, headline: l.fix.answer.split(/(?<=[.!?])\s/)[0].slice(0, 220), proof: { type: 'citation', detail: `from ${l.source} (read ${READ}): “${l.says}”` } }, evidence: [l.source], refs: [f.record.id] }, { publish: true });
      out.answers++;
    } catch (e) { out.skipped.push(`${l.key}: ${e instanceof PrivacyBlockedError ? `privacy: ${e.findings.map((x) => x.type).join(', ')}` : (e as Error).message}`); }
  }
  return out;
}
