// The agent's connectors called from code, with no model: each through the same mcp-remote and sign-in files Claude Code
// and Codex use (code mode's spec), so mcp-remote renews an OAuth token before it expires under its own lease, shared
// with every chat's copy. One process per connector while the watches use it, closed when idle. A sign-in mcp-remote
// can't renew shows as it asking for a browser sign-in on stderr: that is an AuthError, never a hang.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as connectors from '../connectors.ts';
import type { Ctx } from '../ctx.ts';
import type { Answer } from './read.ts';

export interface Spec {
  command: string[];
  env: Record<string, string>;
}

export interface Tool {
  name: string;
  inputSchema?: { type?: string; properties?: Record<string, unknown>; required?: string[] } | undefined;
  annotations?: { readOnlyHint?: boolean | undefined; destructiveHint?: boolean | undefined } | undefined;
}

// Whether code may call a tool unattended: one its server marks read-only, or one the owner approved on a confirm card;
// one marked destructive never, approved or not. Everything else asks the owner first.
export type Trust = 'read_only' | 'approved' | 'asks' | 'refused';

export function trustOf(tool: Tool, approved: boolean): Trust {
  if (tool.annotations?.destructiveHint === true) return 'refused';
  if (tool.annotations?.readOnlyHint === true) return 'read_only';
  return approved ? 'approved' : 'asks';
}

export class McpError extends Error {
  readonly kind: 'auth' | 'not_connected' | 'down';
  constructor(kind: McpError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface Mcp {
  tools(server: string): Promise<Tool[]>;
  call(server: string, tool: string, args: Record<string, unknown>): Promise<Answer>;
  close(): Promise<void>;
}

const AUTH_WORDS = /authoriz|please (?:sign|log) ?in|oauth|invalid_grant|unauthorized|401/i;
const AUTH_HEADER = 'WATCH_AUTH'; // a token connector's Authorization header, handed to its mcp-remote

// How to reach a connector: an OAuth one only when signed in, a token one with its header; undefined when it isn't one.
export function specOf(ctx: Ctx, server: string): Spec | 'not_signed_in' | undefined {
  const s = connectors.load(ctx)[server];
  if (!s) return undefined;
  if (s.shared) {
    if (!connectors.signedIn(ctx, server)) return 'not_signed_in';
    return { command: [ctx.paths.mcpRemote, s.url], env: { BROWSER: 'true' } };
  }
  if (s.header) {
    return {
      command: [ctx.paths.mcpRemote, s.url, '--header', `Authorization:\${${AUTH_HEADER}}`],
      env: { [AUTH_HEADER]: s.header },
    };
  }
  return undefined;
}

export const TIMES = { connectMs: 30_000, callMs: 60_000, idleMs: 120_000 };

interface Open {
  client: Client;
  stderr: string[];
  used: number;
  tools?: Tool[];
}

export class McpPool implements Mcp {
  private readonly open = new Map<string, Promise<Open>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly specFor: (server: string) => Spec | 'not_signed_in' | undefined;

  constructor(specFor: (server: string) => Spec | 'not_signed_in' | undefined) {
    this.specFor = specFor;
  }

  private async connect(server: string): Promise<Open> {
    const spec = this.specFor(server);
    if (spec === undefined) throw new McpError('not_connected', `${server} is not a connector of this agent`);
    if (spec === 'not_signed_in') throw new McpError('auth', `${server} is not signed in`);
    const [command = '', ...args] = spec.command;
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...process.env, ...spec.env })) if (v !== undefined) env[k] = v;
    const transport = new StdioClientTransport({ command, args, env, stderr: 'pipe' });
    const stderr: string[] = [];
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderr.push(chunk.toString());
      if (stderr.length > 40) stderr.shift();
    });
    const client = new Client({ name: 'agentlab-watch', version: '1' });
    const opened: Open = { client, stderr, used: Date.now() };
    client.onclose = () => {
      this.open.delete(server);
    };
    try {
      await within(TIMES.connectMs, client.connect(transport, { timeout: TIMES.connectMs }), () => said(stderr));
    } catch (error) {
      await client.close().catch(() => undefined);
      throw classify(server, error, stderr);
    }
    this.sweep();
    return opened;
  }

  private get(server: string): Promise<Open> {
    let got = this.open.get(server);
    if (!got) {
      got = this.connect(server);
      this.open.set(server, got);
      got.catch(() => this.open.delete(server));
    }
    return got;
  }

  async tools(server: string): Promise<Tool[]> {
    const o = await this.get(server);
    o.used = Date.now();
    const tools: Tool[] = [];
    try {
      let cursor: string | undefined;
      do {
        const page = await o.client.listTools(cursor ? { cursor } : {}, { timeout: TIMES.callMs });
        tools.push(...(page.tools as Tool[]));
        cursor = page.nextCursor;
      } while (cursor);
    } catch (error) {
      await this.drop(server);
      throw classify(server, error, o.stderr);
    }
    return tools;
  }

  async call(server: string, tool: string, args: Record<string, unknown>): Promise<Answer> {
    const o = await this.get(server);
    o.used = Date.now();
    try {
      return (await o.client.callTool({ name: tool, arguments: args }, undefined, { timeout: TIMES.callMs })) as Answer;
    } catch (error) {
      await this.drop(server);
      throw classify(server, error, o.stderr);
    }
  }

  private async drop(server: string): Promise<void> {
    const got = this.open.get(server);
    this.open.delete(server);
    const o = await got?.catch(() => undefined);
    await o?.client.close().catch(() => undefined);
  }

  // Connectors unused for idleMs are closed.
  private sweep(): void {
    this.timer ??= setInterval(() => {
      for (const [server, got] of this.open) {
        void got
          .then((o) => (Date.now() - o.used > TIMES.idleMs ? this.drop(server) : undefined))
          .catch(() => undefined);
      }
    }, TIMES.idleMs);
    this.timer.unref();
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all([...this.open.keys()].map((s) => this.drop(s)));
  }
}

function said(stderr: string[]): string {
  return stderr.join('').slice(-400).trim();
}

function classify(server: string, error: unknown, stderr: string[]): McpError {
  if (error instanceof McpError) return error;
  const why = error instanceof Error ? error.message : String(error);
  const log = said(stderr);
  if (AUTH_WORDS.test(log) || AUTH_WORDS.test(why)) {
    return new McpError('auth', `${server} needs a new sign-in${log ? `: ${log.split('\n').at(-1) ?? ''}` : ''}`);
  }
  return new McpError('down', `${server} did not answer: ${why}${log ? ` (${log.split('\n').at(-1) ?? ''})` : ''}`);
}

async function within<T>(ms: number, work: Promise<T>, why: () => string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`no answer in ${ms / 1000}s ${why()}`.trim()));
    }, ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

// Whether the tool takes these arguments: every one is a property of its input schema with a fitting type (a lone
// numeric placeholder may stand for a number), and every required property is given. '' when it does, else why not.
export function argsFit(tool: Tool, args: Record<string, unknown>): string {
  const schema = tool.inputSchema ?? {};
  const props = schema.properties ?? {};
  for (const [key, given] of Object.entries(args)) {
    const prop = props[key];
    if (!prop || typeof prop !== 'object') return `${tool.name} takes no \`${key}\``;
    const want = (prop as { type?: unknown }).type;
    const types = Array.isArray(want) ? want.map(String) : typeof want === 'string' ? [want] : [];
    if (types.length && !types.some((t) => fits(t, given)))
      return `${tool.name}'s \`${key}\` takes ${types.join(' or ')}`;
  }
  for (const key of schema.required ?? []) if (!(key in args)) return `${tool.name} needs \`${key}\``;
  return '';
}

function fits(type: string, v: unknown): boolean {
  const placeholder = typeof v === 'string' && /^\{\{\w+\}\}$/.test(v);
  switch (type) {
    case 'string':
      return typeof v === 'string';
    case 'number':
    case 'integer':
      return typeof v === 'number' || placeholder;
    case 'boolean':
      return typeof v === 'boolean';
    case 'array':
      return Array.isArray(v);
    case 'object':
      return typeof v === 'object' && v !== null && !Array.isArray(v);
    case 'null':
      return v === null;
    default:
      return true;
  }
}
