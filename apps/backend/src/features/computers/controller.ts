// The computers' routes. The sheet's (the hub's own, for the agent's owner): its pairing code or its connector, a new
// code, forgetting the computer. The relay's, on the hub's public relay host (the edge routes exactly these paths there
// and nowhere else; hooks_domain): a computer pairs once with a code from the sheet, reports the quick-tunnel address
// it has now, and the agent's connector talks to /local/<id>/mcp, which the hub passes on to that address. A quick
// tunnel can't stream, so the MCP endpoint is plain JSON per request: the GET stream is refused (405).
import { PAIR_PATH } from '@agentlab/core/local-rules';
import { PairRequest, ReportRequest } from '@agentlab/core/local';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { OWN, route, type Route } from '@/entry/hub/routes.ts';
import { answered, Refusal, settled } from '@/utils/answer.ts';
import type { ComputersApi } from './service.ts';
import { bodyOf, callOf, refuse, relayAddress, turnedDown } from './utils/relay.ts';

const AGENT = '([\\w-]+)';

export const COMPUTERS_ROUTES: readonly Route[] = [
  route('GET', `/api/agents/${AGENT}/computer`, OWN(), (v, m) =>
    answered('hub.computers.page', v.hub.computers.page(m[0] ?? '', relayAddress(v.ctx.cluster.hooks_domain))),
  ),
  route('POST', `/api/agents/${AGENT}/computer/pair`, OWN(), (v, m) => {
    const relay = relayAddress(v.ctx.cluster.hooks_domain);
    if (!relay) throw new Refusal('This hub has no public address for computers yet.');
    return answered(
      'hub.computers.pair',
      v.hub.computers.startPairing(m[0] ?? '').pipe(Effect.andThen(v.hub.computers.page(m[0] ?? '', relay))),
    );
  }),
  route('POST', `/api/agents/${AGENT}/computer/forget`, OWN(), (v, m) =>
    answered('hub.computers.forget', v.hub.computers.forget(m[0] ?? '').pipe(Effect.as('Computer forgotten'))),
  ),
];

// The relay: no sign-in, a computer's own credentials, and every failure answers alike.
export class RelayController {
  private readonly computers: ComputersApi;

  constructor(computers: ComputersApi) {
    this.computers = computers;
  }

  register(app: FastifyInstance): void {
    const { computers } = this;
    app.post(PAIR_PATH, async (req, reply) => {
      const parsed = PairRequest.safeParse(bodyOf(req));
      if (!parsed.success) return refuse(reply, 400, 'That is not a pairing request.');
      const out = await settled('hub.computers.redeem', computers.redeem(parsed.data));
      if (!out.ok) return turnedDown(reply, out.e);
      return reply.header('Cache-Control', 'no-store').send(out.value);
    });

    app.post('/local/:id/report', async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = ReportRequest.safeParse(bodyOf(req));
      if (!parsed.success) return refuse(reply, 400, 'That is not a report.');
      const out = await settled(
        'hub.computers.report',
        computers.report(id, req.headers.authorization ?? '', parsed.data),
      );
      if (!out.ok) return turnedDown(reply, out.e);
      return reply.header('Cache-Control', 'no-store').send({ ok: true });
    });

    app.post('/local/:id/forget', async (req, reply) => {
      const { id } = req.params as { id: string };
      const work = computers
        .reach(id, req.headers.authorization ?? '')
        .pipe(Effect.flatMap((computer) => computers.forget(computer.agent)));
      const out = await settled('hub.computers.forget', work);
      if (!out.ok) return turnedDown(reply, out.e);
      return reply.header('Cache-Control', 'no-store').send({ ok: true });
    });

    app.all('/local/:id/mcp', async (req, reply) => {
      if (req.method === 'GET')
        return refuse(reply.header('Allow', 'POST, DELETE'), 405, 'No event stream here: POST instead.');
      if (req.method !== 'POST' && req.method !== 'DELETE') return refuse(reply, 405, 'POST or DELETE.');
      const { id } = req.params as { id: string };
      const work = computers
        .reach(id, req.headers.authorization ?? '')
        .pipe(Effect.flatMap((computer) => computers.forward(computer, callOf(req))));
      const out = await settled('hub.computers.relay', work);
      if (!out.ok) return turnedDown(reply, out.e);
      reply.code(out.value.status).header('Cache-Control', 'no-store');
      for (const [name, value] of Object.entries(out.value.headers)) void reply.header(name, value);
      return reply.send(out.value.body);
    });
  }
}
