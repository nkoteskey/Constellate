// Downloads the pinned x0xd for one platform into desktop/resources/x0x/, checked against the
// SHA-256 sums committed below (not just the ones next to the download), so a swapped release
// asset fails the build instead of shipping. Run: node desktop/scripts/fetch-x0x.mjs [platform]
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const X0X_VERSION = '0.59.0'; // keep in step with desktop/lib/x0x.mjs
const SHA256 = {
  'linux-x64-gnu': '2e27cf5acb477bfed6101b63875f405ea8d5db64d3a157600e98de6ae622cee8',
  'linux-arm64-gnu': 'bc38b3425b9d034f30ad51c194d0a49a6b81f6bff2258077ce9d1285fffccc69',
  'macos-arm64': 'feb303161af3797e9fe7338099cf8198e08b721e3399e8d3c6214b1bb835d3ba',
  'macos-x64': 'e67a3da0f19fb3d114904703289f1eb7c21e05968e67c035f0d73659b3cd32fe',
  'windows-x64': '700d6e57919390cbaa030ec348abad42ed459e426b8e27a09937f4a63f546faf',
};

const host = () => ({ 'linux-x64': 'linux-x64-gnu', 'linux-arm64': 'linux-arm64-gnu', 'darwin-arm64': 'macos-arm64', 'darwin-x64': 'macos-x64', 'win32-x64': 'windows-x64' })[`${process.platform}-${process.arch}`];
const platform = process.argv[2] ?? host();
if (!SHA256[platform]) { console.error(`No pinned x0xd for ${platform ?? `${process.platform}-${process.arch}`}`); process.exit(1); }

const ext = platform.startsWith('windows') ? 'zip' : 'tar.gz';
const url = `https://github.com/saorsa-labs/x0x/releases/download/v${X0X_VERSION}/x0x-${platform}.${ext}`;
const res = await fetch(url);
if (!res.ok) { console.error(`Download failed (${res.status}): ${url}`); process.exit(1); }
const buf = Buffer.from(await res.arrayBuffer());
const sum = createHash('sha256').update(buf).digest('hex');
if (sum !== SHA256[platform]) { console.error(`x0xd checksum mismatch for ${platform}: got ${sum}, pinned ${SHA256[platform]}. Nothing was installed.`); process.exit(1); }

const work = mkdtempSync(join(tmpdir(), 'x0x-'));
const archive = join(work, `x0x.${ext}`);
writeFileSync(archive, buf);
execFileSync('tar', ['-xf', archive, '-C', work]); // bsdtar on macOS and Windows reads zip too
const find = (dir, name) => { for (const e of readdirSync(dir)) { const p = join(dir, e); if (statSync(p).isDirectory()) { const f = find(p, name); if (f) return f; } else if (e === name) return p; } return null; };
const exe = platform.startsWith('windows') ? 'x0xd.exe' : 'x0xd';
const bin = find(work, exe);
if (!bin) { console.error(`${exe} not found in ${url}`); process.exit(1); }

const out = resolve(import.meta.dirname, '..', 'resources', 'x0x');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(bin, join(out, exe));
chmodSync(join(out, exe), 0o755);
for (const l of ['LICENSE-MIT', 'LICENSE-APACHE']) { const f = find(work, l); if (f) cpSync(f, join(out, l)); }
writeFileSync(join(out, 'VERSION'), `x0x ${X0X_VERSION} ${platform} sha256:${sum}\n`);
rmSync(work, { recursive: true, force: true });
console.log(`x0xd ${X0X_VERSION} for ${platform}: verified and placed in ${out}`);
