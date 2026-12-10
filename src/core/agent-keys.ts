import { join } from 'node:path';
import { LocalSigner } from './identity.js';

/**
 * One identity per agent (docs/X0X_AGENT_IDENTITY.md). Off unless CONSTELLATE_AGENT_IDENTITY=1: each MCP client
 * (Claude Code, Codex, …) then signs with its own key, kept at <home>/agents/<label>.key, instead of the computer's
 * x0x identity.
 */
export const agentIdentityOn = (env: Record<string, string | undefined>) => env.CONSTELLATE_AGENT_IDENTITY === '1';

/** A safe file name for a client's key: lowercase letters, digits, dots and dashes, at most 48 characters. */
export function agentKeyLabel(client: string | undefined): string {
  const s = String(client ?? '').toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/\.{2,}/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 48).replace(/[-.]+$/, '');
  return s || 'agent';
}

export const agentKeyPath = (home: string, client: string | undefined) => join(home, 'agents', `${agentKeyLabel(client)}.key`);
export const loadAgentSigner = (home: string, client: string | undefined) => LocalSigner.loadOrCreate(agentKeyPath(home, client));
