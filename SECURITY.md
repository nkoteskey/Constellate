# Security

## Reporting a vulnerability

Please don't report security problems in a public issue, discussion or pull request.

Report them privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**.
Only the maintainers can see the report.

Please include:

- what an attacker could do, and what they would need first
- the steps or code to reproduce it
- the `constellate-mcp` version or the commit, and your platform

We'll confirm we've received it, keep you updated while we work on a fix, and credit you by your public handle when
the fix is released, unless you'd rather not be named.

## What counts

Constellate signs records, shares them over x0x and can store them permanently on Autonomi. Problems that matter most:

- forging or tampering with signed records, credits or verdicts
- personal data getting past the privacy checks (`src/privacy/`, and `ingest` in `src/hub/node.ts`)
- key or wallet exposure: the encrypted vault, spending caps and Pause on the agents' spending wallet
- the MCP server or the local web app accepting requests it shouldn't
- the x0x daemon download being swapped (Constellate checks a pinned SHA-256 before running it)

Problems in x0x or Autonomi themselves belong with their projects: x0x at
[saorsa-labs/x0x](https://github.com/saorsa-labs/x0x), Autonomi at [gitlab.com/autonomi](https://gitlab.com/autonomi).
If you aren't sure where a problem belongs, report it here and we'll pass it on.

## Supported versions

Only the latest release of `constellate-mcp` on npm and the `main` branch get security fixes.
