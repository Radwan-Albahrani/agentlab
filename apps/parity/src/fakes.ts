// A T3 stand-in for Accounts and bridge cases: its `t3` and `agent-t3` commands on PATH and its MCP endpoint, each
// answering what the case says and recording every call in order, so two builds' calls to T3 compare as values.
import { appendFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { put, workdir } from './process.ts';

// The token `t3 auth session issue` hands out; the MCP endpoint refuses any other.
export const FAKE_T3_TOKEN = 'fake-t3-token';

export interface CliAnswer {
  stdout?: unknown; // a string is printed as is, anything else as JSON
  stderr?: string;
  exit?: number;
}

export type T3Call = { via: 't3' | 'agent-t3'; args: string[] } | { via: 'mcp'; tool: string; arguments: unknown };

// What a tool answers: a value (sent as structuredContent when it is an object), or an Error (an isError result).
export type ToolAnswer = (args: Record<string, unknown>) => unknown;

export interface FakeT3 {
  env: Record<string, string>; // PATH with the fake commands first, AGENT_T3_URL
  url: string; // the MCP endpoint
  cli(command: 't3' | 'agent-t3', args: readonly string[], answer: CliAnswer): void; // argv starting with args
  tool(name: string, answer: ToolAnswer): void;
  calls(): T3Call[];
  stop(): void;
}

// The commands: a Bun script that logs its argv and prints the answer for the longest matching argv prefix.
const COMMAND = `
const [command, dir, ...args] = process.argv.slice(2);
const fs = require('node:fs');
fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ via: command, args }) + '\\n');
const table = JSON.parse(fs.readFileSync(dir + '/answers.json', 'utf8'))[command] ?? [];
let best;
for (const row of table)
  if (row.args.every((a, i) => args[i] === a) && (!best || row.args.length > best.args.length)) best = row;
const answer = best?.answer ?? {};
if (answer.stdout !== undefined)
  process.stdout.write(typeof answer.stdout === 'string' ? answer.stdout : JSON.stringify(answer.stdout) + '\\n');
if (answer.stderr) process.stderr.write(answer.stderr);
process.exit(answer.exit ?? 0);
`;

interface Row {
  args: readonly string[];
  answer: CliAnswer;
}

function rpc(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: '2.0', id, result });
}

export function fakeT3(): FakeT3 {
  const w = workdir('parity-t3-');
  const bin = join(w.dir, 'bin');
  const log = join(w.dir, 'calls.jsonl');
  const answersFile = join(w.dir, 'answers.json');
  const answers: Record<string, Row[]> = {
    t3: [
      { args: ['auth', 'session', 'issue'], answer: { stdout: { token: FAKE_T3_TOKEN, sessionId: 'fake-session' } } },
    ],
    'agent-t3': [],
  };
  const save = (): void => {
    put(answersFile, answers);
  };
  save();
  put(join(w.dir, 'command.js'), COMMAND);
  for (const command of ['t3', 'agent-t3']) {
    const path = put(
      join(bin, command),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(w.dir, 'command.js'))} ${command} ${JSON.stringify(w.dir)} "$@"\n`,
    );
    chmodSync(path, 0o755);
  }

  const tools = new Map<string, ToolAnswer>();
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      if (new URL(req.url).pathname !== '/mcp') return new Response('not found', { status: 404 });
      if (req.headers.get('authorization') !== `Bearer ${FAKE_T3_TOKEN}`) return new Response('no', { status: 401 });
      if (req.method === 'DELETE') return new Response(null, { status: 200 });
      if (req.method !== 'POST') return new Response(null, { status: 405 });
      const msg = (await req.json()) as { id?: unknown; method?: string; params?: Record<string, unknown> };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      if (msg.method === 'initialize') {
        const res = rpc(msg.id, {
          protocolVersion: msg.params?.['protocolVersion'],
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-t3', version: '1' },
        });
        res.headers.set('mcp-session-id', 'fake-mcp-session');
        return res;
      }
      if (msg.method === 'tools/list')
        return rpc(msg.id, { tools: [...tools.keys()].map((name) => ({ name, inputSchema: { type: 'object' } })) });
      if (msg.method !== 'tools/call')
        return Response.json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no such method' } });
      const name = String(msg.params?.['name']);
      const args = (msg.params?.['arguments'] ?? {}) as Record<string, unknown>;
      appendFileSync(log, `${JSON.stringify({ via: 'mcp', tool: name, arguments: args })}\n`);
      const answer = tools.get(name);
      let value: unknown;
      try {
        value = answer ? answer(args) : new Error(`no tool ${name}`);
      } catch (e) {
        value = e instanceof Error ? e : new Error(String(e));
      }
      if (value instanceof Error)
        return rpc(msg.id, { isError: true, content: [{ type: 'text', text: value.message }] });
      const text = JSON.stringify(value ?? null);
      const structured = typeof value === 'object' && value !== null && !Array.isArray(value);
      return rpc(msg.id, { content: [{ type: 'text', text }], ...(structured ? { structuredContent: value } : {}) });
    },
  });
  const url = `http://127.0.0.1:${server.port}/mcp`;

  return {
    env: { PATH: `${bin}:${process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin'}`, AGENT_T3_URL: url.slice(0, -4) },
    url,
    cli(command, args, answer) {
      const rows = answers[command] ?? [];
      answers[command] = [...rows.filter((r) => r.args.join('\0') !== args.join('\0')), { args, answer }];
      save();
    },
    tool(name, answer) {
      tools.set(name, answer);
    },
    calls() {
      if (!existsSync(log)) return [];
      return readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as T3Call);
    },
    stop() {
      void server.stop(true);
      w.remove();
    },
  };
}
