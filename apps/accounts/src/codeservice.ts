// Code mode's service (supervisord's `code-mode`, running only while the owner has it on; codemode.ts switches it):
// one pctx for the whole agent on 127.0.0.1:PORT, which Claude Code and Codex reach over HTTP, in front of one copy of
// each of the agent's connectors.
//
// Each connector runs once here and is offered to pctx through its own unix socket, with all its tools but those that
// need the owner's OK (needsOwner): those are left out and refused, so they stay direct tool calls, asked first. A
// connector is offered once it answered the MCP handshake and its tool list (within PROBE_SECONDS, each in parallel);
// one that didn't is left out, named in the server's instructions, and tried again every RETRY_SECONDS, so it never
// stops the others.
import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Tool as McpTool } from '@modelcontextprotocol/sdk/types.js';
import * as connectors from './connectors.ts';
import type { Ctx } from './ctx.ts';
import { isRecord, str, writeText } from './files.ts';

export const PORT = 8792;
export const URL = `http://127.0.0.1:${PORT}/mcp`;
const PCTX = '/usr/local/bin/pctx';
export const TIMES = { probeMs: 30_000, retryMs: 300_000, tickMs: 10_000, callMs: 600_000 };
const AUTH_VAR = 'CODE_MODE_AUTH'; // a token connector's Authorization header, handed to its mcp-remote
const DESCRIPTION =
  "Your owner's connectors (GitHub, Linear, Sentry, ...) as TypeScript functions, for work that needs many calls. " +
  'Find them with list_functions and get_function_details, then write ONE script for execute_typescript: define ' +
  '`async function run()`, await each `Namespace.function({...})`, filter in code and return only what you need. ' +
  "Scripts may read and change things for the work your owner asked for. Tools that need your owner's OK " +
  '(merging, deleting, closing, messages and comments to people, sharing and access, deploys, money) are not ' +
  'offered here: ask your owner first, then call the tool directly.';
// What needs the owner's OK (merges, deletes, closing issues or PRs, messages to people, access, live deploys, money)
// as the verbs a tool's name says it with. A tool needs it when its name has one of them and no reading word
// (get_comment only reads), or the connector marks it destructive; one the connector marks read-only never does.
const OWNER_WORDS = new Set(
  [
    'merge delete remove destroy purge erase close force',
    'send email message reply comment post publish notify',
    'invite share grant revoke',
    'deploy rollback promote',
    'pay charge refund transfer payout purchase',
  ]
    .join(' ')
    .split(' '),
);
const READ_WORDS = new Set(
  'get list search find fetch read query describe show view count lookup retrieve whoami'.split(' '),
);

// A name's words, split at _, -, spaces and camelCase.
export function words(name: string): string[] {
  return [...name.matchAll(/[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])/g)].map((m) => m[0].toLowerCase());
}

export function needsOwner(tool: { name: string; annotations?: Record<string, unknown> | undefined }): boolean {
  const hints = tool.annotations ?? {};
  if (hints['readOnlyHint'] === true) return false;
  const w = words(tool.name);
  return hints['destructiveHint'] === true || (w.some((x) => OWNER_WORDS.has(x)) && !w.some((x) => READ_WORDS.has(x)));
}

export interface Spec {
  command: string[];
  env: Record<string, string>;
}

// The connectors that may answer: token ones, and OAuth ones signed in, each through mcp-remote; the key is its
// namespace in scripts.
export function specs(ctx: Ctx): Record<string, Spec> {
  const out: Record<string, Spec> = {};
  const store = connectors.load(ctx);
  for (const name of Object.keys(store).sort()) {
    const s = store[name];
    if (!s) continue;
    const key = name.replaceAll('-', '_');
    if (s.shared && connectors.signedIn(ctx, name)) out[key] = { command: [ctx.paths.mcpRemote, s.url], env: {} };
    else if (s.header) {
      out[key] = {
        command: [ctx.paths.mcpRemote, s.url, '--header', `Authorization:\${${AUTH_VAR}}`],
        env: { [AUTH_VAR]: s.header },
      };
    }
  }
  return out;
}

type Message = Record<string, unknown>;

function refused(text: string) {
  return { content: [{ type: 'text', text }], isError: true };
}

// One connector's process, its handshake and tools, and the socket pctx reaches it on.
export class Connector {
  readonly key: string;
  readonly spec: Spec;
  readonly socket: string;
  tools: McpTool[] = []; // all but those that need the owner's OK
  error = '';
  tried = 0; // epoch ms
  private client: Client | undefined;
  private server: Server | undefined;
  private serverInfo: Record<string, unknown> = {};
  private alive = false;
  pid: number | undefined;

  constructor(folder: string, key: string, spec: Spec) {
    this.key = key;
    this.spec = spec;
    this.socket = join(folder, `${key}.sock`);
  }

  get up(): boolean {
    return !this.error && this.alive;
  }

  // Starts it and asks its handshake and tool list; false (and `error` says why) when it did not answer in time.
  async start(probeMs = TIMES.probeMs): Promise<boolean> {
    await this.stop();
    this.tried = Date.now();
    this.error = '';
    const [command = '', ...args] = this.spec.command;
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...process.env, ...this.spec.env })) if (v !== undefined) env[k] = v;
    const transport = new StdioClientTransport({ command, args, env, stderr: 'inherit' });
    const client = new Client({ name: 'agentlab-code-mode', version: '1' });
    client.onclose = () => {
      this.alive = false;
    };
    this.client = client;
    try {
      await within(probeMs, 'initialize', client.connect(transport, { timeout: probeMs }));
      this.alive = true;
      this.pid = transport.pid ?? undefined;
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await within(
          probeMs,
          'tools/list',
          client.listTools(cursor ? { cursor } : {}, { timeout: probeMs }),
        );
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      this.tools = tools.filter((t) => !needsOwner(t));
    } catch (error) {
      await this.stop();
      this.error = error instanceof Error ? error.message : String(error);
      return false;
    }
    this.serverInfo = { ...client.getServerVersion() };
    await this.listen();
    return true;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
    const client = this.client;
    this.client = undefined;
    this.alive = false;
    this.pid = undefined;
    await client?.close().catch(() => undefined);
  }

  // pctx's request -> our answer (undefined for a notification): the handshake and tool list as cached, a call of a
  // tool it offers passed on, anything else refused.
  async answer(msg: Message): Promise<Message | undefined> {
    const id = msg['id'];
    if (id === undefined || id === null) return undefined;
    const method = str(msg['method']);
    const params = isRecord(msg['params']) ? msg['params'] : {};
    let result: unknown;
    if (method === 'initialize') {
      result = {
        protocolVersion: str(params['protocolVersion']) || '2025-06-18',
        capabilities: { tools: {} },
        // name and version are both required: pctx refuses a handshake without either
        serverInfo: { name: this.key, version: '1', ...this.serverInfo },
      };
    } else if (method === 'ping') result = {};
    else if (method === 'tools/list') result = { tools: this.tools };
    else if (method === 'tools/call') result = await this.call(params);
    else return { jsonrpc: '2.0', id, error: { code: -32601, message: `${method} is not offered` } };
    return { jsonrpc: '2.0', id, result };
  }

  async call(params: Record<string, unknown>): Promise<unknown> {
    const name = str(params['name']);
    if (!this.tools.some((t) => t.name === name)) {
      return refused(`${name} needs your owner's OK: ask your owner first, then call it directly (not from a script).`);
    }
    const client = this.client;
    if (!client) return refused(`${this.key} did not answer: it is not running`);
    try {
      const args = isRecord(params['arguments']) ? params['arguments'] : {};
      return await client.callTool({ name, arguments: args }, undefined, { timeout: TIMES.callMs });
    } catch (error) {
      return refused(`${this.key} did not answer: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async listen(): Promise<void> {
    rmSync(this.socket, { force: true });
    // pctx's nc closes its side once it sent everything: answers still go back on the open half
    const server = createServer({ allowHalfOpen: true }, (sock) => {
      let buffered = '';
      const calls: Promise<void>[] = [];
      let order = Promise.resolve();
      const reply = async (msg: Message) => {
        const out = await this.answer(msg);
        if (out !== undefined && sock.writable) sock.write(`${JSON.stringify(out)}\n`);
      };
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string) => {
        buffered += chunk;
        let nl;
        while ((nl = buffered.indexOf('\n')) !== -1) {
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          let msg: unknown;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (!isRecord(msg)) continue;
          // calls run side by side (a script's Promise.all), the rest in order
          if (msg['method'] === 'tools/call') calls.push(reply(msg));
          else order = order.then(() => reply(msg));
        }
      });
      sock.on('end', () => {
        void Promise.all([order, ...calls]).finally(() => sock.end()); // every call answered before it closes
      });
      sock.on('error', () => undefined); // pctx may have gone
    });
    await new Promise<void>((resolve) => server.listen(this.socket, resolve));
    this.server = server;
  }
}

async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`no answer to ${what} in ${ms / 1000}s`));
    }, ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

// pctx.json: each connector that answered, through its socket (nc relays pctx's stdio to it); the instructions name
// the ones left out.
export function pctxConfig(up: Connector[], leftOut: string[]) {
  const description = leftOut.length
    ? `${DESCRIPTION} Not available right now (use their direct tools): ${[...leftOut].sort().join(', ')}.`
    : DESCRIPTION;
  return {
    name: 'code',
    version: '1.0.0',
    description,
    servers: up.map((c) => ({ name: c.key, command: 'nc', args: ['-NU', c.socket] })),
    logger: { level: 'warn', colors: false },
  };
}

// Keeps the connectors and pctx in line with what is set up: new connectors and sign-ins are tried on the next tick,
// ones left out every retryMs, a stopped one at once; pctx restarts when what it offers changes.
export async function serve(ctx: Ctx): Promise<never> {
  mkdirSync(ctx.paths.codeMode, { recursive: true, mode: 0o700 });
  const running = new Map<string, Connector>();
  let pctx: ReturnType<typeof Bun.spawn> | undefined;
  let offered = '';
  for (;;) {
    const wanted = specs(ctx);
    for (const [key, c] of running) {
      if (!(key in wanted)) {
        await c.stop();
        running.delete(key);
      }
    }
    const due: Connector[] = [];
    for (const [key, spec] of Object.entries(wanted)) {
      let c = running.get(key);
      if (!c || !Bun.deepEquals(c.spec, spec)) {
        await c?.stop();
        c = new Connector(ctx.paths.codeMode, key, spec);
        running.set(key, c);
        due.push(c);
      } else if (!c.up && (!c.error || Date.now() - c.tried > TIMES.retryMs)) due.push(c);
    }
    await Promise.all(due.map((c) => c.start()));
    for (const c of due)
      ctx.log.info(c.up ? `${c.key}: offered, ${c.tools.length} tools` : `${c.key}: left out (${c.error})`);
    const up = [...running.values()].filter((c) => c.up);
    const config = pctxConfig(
      up,
      [...running.values()].filter((c) => !c.up).map((c) => c.key),
    );
    const text = JSON.stringify(config, null, 1);
    if (text !== offered || (pctx !== undefined && pctx.exitCode !== null)) {
      if (pctx?.exitCode === null) {
        pctx.kill();
        await pctx.exited;
      }
      pctx = undefined;
      offered = text;
      if (up.length) {
        const path = join(ctx.paths.codeMode, 'pctx.json');
        writeText(path, text, 0o600);
        const listen = ['--host', '127.0.0.1', '--port', String(PORT), '--no-banner'];
        // stateful: a chat's session keeps its connections, instead of new ones for every call
        pctx = Bun.spawn([PCTX, '--config', path, 'code-mode', 'start', ...listen, '--stateful-http'], {
          stdout: 'inherit',
          stderr: 'inherit',
        });
        ctx.log.info(`pctx serves ${up.map((c) => c.key).join(', ')} on ${URL}`);
      } else ctx.log.info('no connector answers: pctx waits for one');
    }
    await Bun.sleep(TIMES.tickMs);
  }
}
