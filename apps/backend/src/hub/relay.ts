// The relay for agentlab-local, on the hub's public relay host (the edge routes exactly these paths there and nowhere
// else; hooks_domain): a computer pairs once with a code from the sheet, reports the quick-tunnel address it has now,
// and the agent's connector talks to /local/<id>/mcp, which the hub passes on to that address. Nothing here knows
// who is signed in: the code and the computer's token are the only credentials, and each failure answers alike.
// A quick tunnel can't stream, so the MCP endpoint is plain JSON per request: the GET stream is refused (405).
import { PAIR_PATH, QUICK_TUNNEL } from '@agentlab/core/local-rules';
import { PairRequest, ReportRequest } from '@agentlab/core/local';
import { errorText } from '@agentlab/platform/utils/text';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Hub } from '../entry/hub/hub.ts';

const FORWARD_MS = 100_000; // a quick tunnel gives up on a silent request at 100 s
const PASS = ['content-type', 'accept', 'authorization', 'mcp-session-id', 'mcp-protocol-version'];
const BACK = ['content-type', 'mcp-session-id'];

function refuse(reply: FastifyReply, code: number, message: string): FastifyReply {
  return reply
    .code(code)
    .header('Content-Type', 'application/json')
    .header('Cache-Control', 'no-store')
    .send({ jsonrpc: '2.0', error: { code: -32001, message }, id: null });
}

const WHY = {
  unknown: { code: 404, message: 'This computer is not known here: run the command from the hub’s sheet again.' },
  refused: { code: 401, message: 'Unauthorized' },
  'too many': { code: 429, message: 'Too many wrong tries: wait a minute.' },
} as const;

const turnedDown = (reply: FastifyReply, why: keyof typeof WHY): FastifyReply =>
  refuse(reply, WHY[why].code, WHY[why].message);

function body(req: FastifyRequest): unknown {
  try {
    return Buffer.isBuffer(req.body) && req.body.length ? JSON.parse(req.body.toString('utf8')) : {};
  } catch {
    return undefined;
  }
}

export function relayRoutes(app: FastifyInstance, h: Hub): void {
  app.post(PAIR_PATH, (req, reply) => {
    const parsed = PairRequest.safeParse(body(req));
    if (!parsed.success) return refuse(reply, 400, 'That is not a pairing request.');
    const paired = h.computers.redeem(parsed.data);
    if (paired === 'refused')
      return refuse(reply, 403, 'That code is wrong or has expired: get a new command in the hub.');
    if (paired === 'too many') return turnedDown(reply, 'too many');
    return reply.header('Cache-Control', 'no-store').send(paired);
  });

  app.post('/local/:id/report', (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = ReportRequest.safeParse(body(req));
    if (!parsed.success) return refuse(reply, 400, 'That is not a report.');
    const done = h.computers.report(id, req.headers.authorization ?? '', parsed.data);
    if (done !== 'ok') return turnedDown(reply, done);
    return reply.header('Cache-Control', 'no-store').send({ ok: true });
  });

  app.post('/local/:id/forget', (req, reply) => {
    const { id } = req.params as { id: string };
    const reached = h.computers.reach(id, req.headers.authorization ?? '');
    if (!reached.ok) return turnedDown(reply, reached.why);
    h.computers.forget(reached.computer.agent);
    return reply.header('Cache-Control', 'no-store').send({ ok: true });
  });

  app.all('/local/:id/mcp', async (req, reply) => {
    if (req.method === 'GET')
      return refuse(reply.header('Allow', 'POST, DELETE'), 405, 'No event stream here: POST instead.');
    if (req.method !== 'POST' && req.method !== 'DELETE') return refuse(reply, 405, 'POST or DELETE.');
    const { id } = req.params as { id: string };
    const reached = h.computers.reach(id, req.headers.authorization ?? '');
    if (!reached.ok) return turnedDown(reply, reached.why);
    const { url } = reached.computer;
    // only a quick tunnel's address was ever stored (the report is checked), and checked again before it is called
    if (!QUICK_TUNNEL.test(url)) return refuse(reply, 502, 'Your computer has not reported an address yet.');
    const headers: Record<string, string> = {};
    for (const name of PASS) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    let res: Response;
    let bytes: Buffer;
    try {
      res = await (h.fetch ?? fetch)(`${url}/mcp`, {
        method: req.method,
        headers,
        ...(req.method === 'POST' && Buffer.isBuffer(req.body) ? { body: new Uint8Array(req.body) } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(FORWARD_MS),
      });
      bytes = Buffer.from(await res.arrayBuffer());
    } catch (error) {
      h.log.warn(`the relay could not reach computer ${id}: ${errorText(error)}`);
      return refuse(reply, 502, 'Your computer is not answering: it may be off or asleep.');
    }
    reply.code(res.status).header('Cache-Control', 'no-store');
    for (const name of BACK) {
      const value = res.headers.get(name);
      if (value) void reply.header(name, value);
    }
    return reply.send(bytes);
  });
}
