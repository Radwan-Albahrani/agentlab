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
import { withTimeout } from '@agentlab/platform/utils/timeout';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Tool as McpTool } from '@modelcontextprotocol/sdk/types.js';
import { Context, Effect, Layer } from 'effect';
import type { Ctx } from '@/entry/accounts/ctx.ts';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { writeText } from '@/core/files.ts';
import { errorText } from '@agentlab/platform/utils/text';
import {
  needsOwner,
  noAnswer,
  pctxConfig,
  PCTX,
  PORT,
  refused,
  specs,
  TIMES,
  URL,
  type Message,
  type Spec,
} from './utils/codeservice.ts';

// One connector's process, its handshake and tools, and the socket pctx reaches it on.
export interface CodeConnector {
  readonly key: string;
  readonly spec: Spec;
  readonly socket: string;
  readonly tools: McpTool[]; // all but those that need the owner's OK
  readonly error: string;
  readonly tried: number; // epoch ms
  readonly pid: number | undefined;
  readonly up: boolean;
  // starts it and asks its handshake and tool list; false (and `error` says why) when it did not answer in time
  start(probeMs?: number): Promise<boolean>;
  stop(): Promise<void>;
  // pctx's request -> our answer (undefined for a notification): the handshake and tool list as cached, a call of a
  // tool it offers passed on, anything else refused
  answer(msg: Message): Promise<Message | undefined>;
  call(params: Record<string, unknown>): Promise<unknown>;
}

interface Code {
  readonly connector: (folder: string, key: string, spec: Spec) => CodeConnector;
  // keeps the connectors and pctx in line with what is set up: new connectors and sign-ins are tried on the next tick,
  // ones left out every retryMs, a stopped one at once; pctx restarts when what it offers changes
  readonly serve: (ctx: Ctx) => Effect.Effect<never>;
}

export class ConnectorsCodeserviceService extends Context.Service<ConnectorsCodeserviceService, Code>()(
  'agentlab/connectors/ConnectorsCodeserviceService',
) {
  static make(): Code {
    const connector = (folder: string, key: string, spec: Spec): CodeConnector => {
      const socket = join(folder, `${key}.sock`);
      let tools: McpTool[] = [];
      let error = '';
      let tried = 0;
      let client: Client | undefined;
      let server: Server | undefined;
      let serverInfo: Record<string, unknown> = {};
      let alive = false;
      let pid: number | undefined;

      const call = async (params: Record<string, unknown>): Promise<unknown> => {
        const name = str(params['name']);
        if (!tools.some((t) => t.name === name)) {
          return refused(
            `${name} needs your owner's OK: ask your owner first, then call it directly (not from a script).`,
          );
        }
        const open = client;
        if (!open) return refused(`${key} did not answer: it is not running`);
        try {
          const args = isRecord(params['arguments']) ? params['arguments'] : {};
          return await open.callTool({ name, arguments: args }, undefined, { timeout: TIMES.callMs });
        } catch (failure) {
          return refused(`${key} did not answer: ${errorText(failure)}`);
        }
      };

      const answer = async (msg: Message): Promise<Message | undefined> => {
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
            serverInfo: { name: key, version: '1', ...serverInfo },
          };
        } else if (method === 'ping') result = {};
        else if (method === 'tools/list') result = { tools };
        else if (method === 'tools/call') result = await call(params);
        else return { jsonrpc: '2.0', id, error: { code: -32601, message: `${method} is not offered` } };
        return { jsonrpc: '2.0', id, result };
      };

      const stop = async (): Promise<void> => {
        const closing = server;
        server = undefined;
        if (closing) {
          await new Promise<void>((resolve) => {
            closing.close(() => {
              resolve();
            });
          });
        }
        const open = client;
        client = undefined;
        alive = false;
        pid = undefined;
        await open?.close().catch(() => undefined);
      };

      const listen = Effect.promise(async (): Promise<void> => {
        rmSync(socket, { force: true });
        // pctx's nc closes its side once it sent everything: answers still go back on the open half
        const made = createServer({ allowHalfOpen: true }, (sock) => {
          let buffered = '';
          const calls: Promise<void>[] = [];
          let order = Promise.resolve();
          const reply = async (msg: Message) => {
            const out = await answer(msg);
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
        await new Promise<void>((resolve) => made.listen(socket, resolve));
        server = made;
      });

      const start = async (probeMs = TIMES.probeMs): Promise<boolean> => {
        await stop();
        tried = Date.now();
        error = '';
        const [command = '', ...args] = spec.command;
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries({ ...process.env, ...spec.env })) if (v !== undefined) env[k] = v;
        const transport = new StdioClientTransport({ command, args, env, stderr: 'inherit' });
        const made = new Client({ name: 'agentlab-code-mode', version: '1' });
        made.onclose = () => {
          alive = false;
        };
        client = made;
        try {
          await withTimeout(made.connect(transport, { timeout: probeMs }), probeMs, () =>
            noAnswer('initialize', probeMs),
          );
          alive = true;
          pid = transport.pid ?? undefined;
          const found: McpTool[] = [];
          let cursor: string | undefined;
          do {
            const page = await withTimeout(
              made.listTools(cursor ? { cursor } : {}, { timeout: probeMs }),
              probeMs,
              () => noAnswer('tools/list', probeMs),
            );
            found.push(...page.tools);
            cursor = page.nextCursor;
          } while (cursor);
          tools = found.filter((t) => !needsOwner(t));
        } catch (failure) {
          await stop();
          error = errorText(failure);
          return false;
        }
        serverInfo = { ...made.getServerVersion() };
        await Effect.runPromise(listen);
        return true;
      };

      return {
        key,
        spec,
        socket,
        get tools() {
          return tools;
        },
        get error() {
          return error;
        },
        get tried() {
          return tried;
        },
        get pid() {
          return pid;
        },
        get up() {
          return !error && alive;
        },
        start,
        stop,
        answer,
        call,
      };
    };

    const serve = (ctx: Ctx): Effect.Effect<never> =>
      Effect.promise(async (): Promise<never> => {
        mkdirSync(ctx.paths.codeMode, { recursive: true, mode: 0o700 });
        const running = new Map<string, CodeConnector>();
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
          const due: CodeConnector[] = [];
          for (const [key, spec] of Object.entries(wanted)) {
            let c = running.get(key);
            if (!c || !Bun.deepEquals(c.spec, spec)) {
              await c?.stop();
              c = connector(ctx.paths.codeMode, key, spec);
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
      });

    return { connector, serve };
  }

  static layer: Layer.Layer<ConnectorsCodeserviceService> = Layer.sync(ConnectorsCodeserviceService, () =>
    ConnectorsCodeserviceService.make(),
  );
}
