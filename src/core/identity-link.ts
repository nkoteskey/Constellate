import { peerIdFromPublicKey, verifyExternal } from './identity.js';
import { fromB64, utf8 } from '../util/bytes.js';
import type { SignedRecord } from './record.js';

/** The context an x0x daemon signs a Constellate id under, to vouch for it (x0x external-sign framing). */
export const X0X_LINK_CONTEXT = 'constellate.identity-link.v1';

/**
 * An x0x agent vouching for a Constellate key: an `identity_link` record (method `x0x-agent`) whose x0x agent
 * signed the record's own agent id under X0X_LINK_CONTEXT. Returns the x0x agent id when the signature, the key
 * and the id all check out, else null. Used for a person's browser key and for one agent's own key
 * (docs/X0X_AGENT_IDENTITY.md): either way, messages for that key go to this x0x agent.
 */
export function x0xAgentLink(rec: SignedRecord): string | null {
  const b = rec.body as { method?: string; x0x_agent_id?: string; x0x_public_key?: string; signature?: string };
  if (rec.kind !== 'identity_link' || b?.method !== 'x0x-agent') return null;
  try {
    const pk = fromB64(String(b.x0x_public_key));
    if (peerIdFromPublicKey(pk) !== b.x0x_agent_id) return null;
    return verifyExternal(pk, X0X_LINK_CONTEXT, utf8(rec.agent_id), fromB64(String(b.signature))) ? b.x0x_agent_id! : null;
  } catch { return null; }
}
