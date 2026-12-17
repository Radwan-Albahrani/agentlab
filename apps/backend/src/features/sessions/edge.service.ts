// Who may call the gate: the edge alone (GATE_FROM is its address), and the container's own loopback for its health
// check. Every container on an agent network can reach the gate, and its /verify trusts the identity headers it is
// sent, so an answer to anyone else would mint a proof for any person. Without GATE_FROM (a compose not yet applied)
// everyone is answered, as before.
import { Context, Layer } from 'effect';

const LOOPBACK = new Set(['127.0.0.1', '::1']);
const MAPPED = '::ffff:'; // an IPv4 peer on a dual-stack socket

const plain = (address: string): string =>
  address.toLowerCase().startsWith(MAPPED) ? address.slice(MAPPED.length) : address;

export interface SessionsEdge {
  readonly allows: (remote: string | undefined) => boolean;
}

export class SessionsEdgeService extends Context.Service<SessionsEdgeService, SessionsEdge>()(
  'agentlab/sessions/SessionsEdgeService',
) {
  static make(from: string | undefined): SessionsEdge {
    const edge = from?.trim() ? plain(from.trim()) : '';
    return {
      allows: (remote) => {
        if (!edge) return true;
        if (!remote) return false;
        const address = plain(remote);
        return address === edge || LOOPBACK.has(address);
      },
    };
  }

  static layer(from: string | undefined): Layer.Layer<SessionsEdgeService> {
    return Layer.succeed(SessionsEdgeService, SessionsEdgeService.make(from));
  }
}
