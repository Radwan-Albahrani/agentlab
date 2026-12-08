// The MCP server talks over stdio; the agent reaches it over streamable HTTP. Each session the agent opens gets its own
// server process, and every request is checked against the token before anything else reads it. Every answer is plain
// JSON (a quick tunnel can't carry an event stream), so there is no GET stream: it is refused.
import { randomUUID } from 'node:crypto';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isInitializeRequest, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { tokenMatches } from './token.ts';

export interface Command {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}

export interface BridgeOptions {
  host: string; // 127.0.0.1: only the tunnel on this computer reaches it
  port: number;
  token: string;
  server: Command;
  maxSessions?: number;
  idleMs?: number; // a session nobody used for this long is closed, and its server with it
  said?: (line: string) => void; // what happened, for the log: never a token or a message's content
}

export interface Bridge {
  port: number;
  sessions(): number;
  stop(): Promise<void>;
}

interface Session {
  http: WebStandardStreamableHTTPServerTransport;
  stdio: StdioClientTransport;
  seen: number;
}

const PATH = '/mcp';

function refuse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }, { status, headers });
}

export function startBridge(o: BridgeOptions): Promise<Bridge> {
  const said = o.said ?? (() => undefined);
  const maxSessions = o.maxSessions ?? 16;
  const idleMs = o.idleMs ?? 60 * 60_000;
  const sessions = new Map<string, Session>();

  const close = async (id: string, why: string) => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    said(`session closed (${why}), ${sessions.size} open`);
    await Promise.allSettled([s.http.close(), s.stdio.close()]);
  };

  const open = async (): Promise<Session> => {
    if (sessions.size >= maxSessions) {
      const oldest = [...sessions.entries()].toSorted((a, b) => a[1].seen - b[1].seen)[0];
      if (oldest) await close(oldest[0], 'too many sessions');
    }
    const stdio = new StdioClientTransport({ ...o.server, stderr: 'pipe' });
    const session: Session = {
      stdio,
      seen: Date.now(),
      http: new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          sessions.set(id, session);
          said(`session opened, ${sessions.size} open`);
        },
        onsessionclosed: (id) => void close(id, 'the agent ended it'),
      }),
    };
    // a response goes back as the JSON answer of its own request (the transport routes it by id)
    session.http.onmessage = (message: JSONRPCMessage) => void stdio.send(message).catch(() => undefined);
    stdio.onmessage = (message: JSONRPCMessage) => void session.http.send(message).catch(() => undefined);
    stdio.onclose = () => {
      if (session.http.sessionId) void close(session.http.sessionId, 'its server exited');
      else void session.http.close();
    };
    stdio.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) said(`server: ${line.slice(0, 300)}`);
    });
    await stdio.start();
    await session.http.start();
    return session;
  };

  const handle = async (req: Request): Promise<Response> => {
    if (new URL(req.url).pathname !== PATH) return refuse(404, 'Not found: the address ends in /mcp');
    if (!tokenMatches(req.headers.get('authorization'), o.token)) return refuse(401, 'Unauthorized');
    if (req.method === 'GET') return refuse(405, 'No event stream here: POST instead', { allow: 'POST, DELETE' });
    const id = req.headers.get('mcp-session-id');
    if (id) {
      const s = sessions.get(id);
      if (!s) return refuse(404, 'Session not found');
      s.seen = Date.now();
      return s.http.handleRequest(req);
    }
    if (req.method !== 'POST') return refuse(400, 'No session: start with initialize');
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return refuse(400, 'The body is not JSON');
    }
    const first: unknown = Array.isArray(body) ? (body as unknown[])[0] : body;
    if (!isInitializeRequest(first)) return refuse(400, 'No session: start with initialize');
    const s = await open();
    const answer = await s.http.handleRequest(req, { parsedBody: body });
    // an initialize that did not open a session leaves nothing running
    if (!s.http.sessionId) await Promise.allSettled([s.http.close(), s.stdio.close()]);
    return answer;
  };

  // idleTimeout 0: a tool call can take as long as it takes
  const server = Bun.serve({ hostname: o.host, port: o.port, idleTimeout: 0, fetch: handle });
  const sweep = setInterval(
    () => {
      const now = Date.now();
      for (const [id, s] of sessions) if (now - s.seen > idleMs) void close(id, 'idle');
    },
    Math.min(idleMs, 60_000),
  );
  return Promise.resolve({
    port: server.port ?? o.port,
    sessions: () => sessions.size,
    stop: async () => {
      clearInterval(sweep);
      await Promise.allSettled([...sessions.keys()].map((id) => close(id, 'stopping')));
      await server.stop(true);
    },
  });
}
