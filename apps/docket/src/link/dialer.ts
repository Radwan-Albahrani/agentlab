// The service's links to the agents: one WebSocket per agent in cluster.json, dialled from here (an agent may not open
// connections to shared services), driven by the link machine. Calls to an agent go through the live link's client;
// with none, they fail as unreachable and their job tries again.
import { CallError, type Client } from '@agentlab/contracts';
import { KEY_HEADER, LINK_PATH, REFUSED, toAgent, toDocket } from '@agentlab/contracts/docket-link';
import { toAgentSteer } from '@agentlab/contracts/docket-steer';
import { peer, type Channel } from '@agentlab/contracts/link';
import type { ClusterJson } from '@agentlab/cluster';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createActor, type Actor as XActor } from 'xstate';
import type { Ctx } from '../ctx.ts';
import type { Mcp } from '../mcp/server.ts';
import { handlersFor } from './handlers.ts';
import { linkMachine } from './machine.ts';

// What an agent serves on the link: the calls of docket-link.ts and the owner's steer of a running issue.
export const AGENT_CALLS = { ...toAgent, ...toAgentSteer };
export type AgentClient = Client<typeof AGENT_CALLS>;

export interface LinkOptions {
  secrets: string; // the service's secrets folder: links/<agent>.key
  url?: (agent: ClusterJson['agents'][number]) => string;
  onLive?: (agent: string) => void;
  timeoutMs?: number;
}

const KEY_CHECK_MS = 30_000; // a refused link looks for a new key this often

function stampOf(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

class Dialer {
  readonly actor: XActor<typeof linkMachine>;
  client: AgentClient | undefined;
  private socket: WebSocket | undefined;
  private keyStamp = '';
  private keyTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly agent: ClusterJson['agents'][number];
  private readonly links: Links;

  constructor(links: Links, agent: ClusterJson['agents'][number]) {
    this.links = links;
    this.agent = agent;
    this.actor = createActor(linkMachine, { input: { agent: agent.id } });
    this.actor.subscribe((snap) => {
      if (snap.value === 'connecting' && !this.socket) this.open();
      if (snap.value === 'refused') this.watchKey();
    });
    this.actor.start();
    this.actor.send({ type: 'dial' });
  }

  get state(): string {
    return String(this.actor.getSnapshot().value);
  }

  private keyPath(): string {
    return join(this.links.opts.secrets, 'links', `${this.agent.id}.key`);
  }

  private open(): void {
    let key = '';
    this.keyStamp = stampOf(this.keyPath());
    try {
      key = readFileSync(this.keyPath(), 'utf8').trim();
    } catch {
      key = '';
    }
    if (!key) {
      queueMicrotask(() => {
        this.actor.send({ type: 'refused', reason: 'no link key yet (agentctl apply writes it)' });
      });
      return;
    }
    const url = this.links.opts.url?.(this.agent) ?? `ws://${this.agent.hostname}:8790${LINK_PATH}`;
    const ws = new WebSocket(url, { headers: { [KEY_HEADER]: key } });
    this.socket = ws;
    const channel: Channel = {
      send: (text) => {
        ws.send(text);
      },
      onMessage: (fn) => {
        ws.addEventListener('message', (e: MessageEvent) => {
          fn(typeof e.data === 'string' ? e.data : Buffer.from(e.data as ArrayBuffer).toString('utf8'));
        });
      },
      onClose: (fn) => {
        ws.addEventListener('close', () => {
          fn();
        });
      },
    };
    ws.addEventListener('open', () => {
      this.actor.send({ type: 'opened' });
      const client = peer(channel, toDocket, handlersFor(this.links.ctx, this.links.mcp, this.agent.id), AGENT_CALLS, {
        timeoutMs: this.links.opts.timeoutMs ?? 120_000,
        onError: (path, error) => {
          this.links.ctx.log.error(`link ${this.agent.id} ${path}:`, error);
        },
      });
      client
        .hello({})
        .then((hello) => {
          if (hello.agent !== this.agent.id) {
            this.actor.send({ type: 'hello_wrong', reason: `it answered as ${hello.agent}` });
            ws.close();
            return;
          }
          this.client = client;
          this.actor.send({ type: 'hello_ok' });
          this.links.ctx.log.info(`link ${this.agent.id} is live`);
          this.links.opts.onLive?.(this.agent.id);
        })
        .catch((error: unknown) => {
          this.actor.send({ type: 'closed', reason: `hello failed: ${String(error)}` });
          ws.close();
        });
    });
    ws.addEventListener('close', (e: CloseEvent) => {
      this.socket = undefined;
      this.client = undefined;
      if (e.code === REFUSED) this.actor.send({ type: 'refused', reason: 'the agent refused the link key' });
      else this.actor.send({ type: 'closed', reason: e.reason || `closed (${e.code})` });
    });
  }

  // A refused link is dialled again once its key file changes.
  private watchKey(): void {
    clearTimeout(this.keyTimer);
    this.keyTimer = setTimeout(() => {
      if (this.state !== 'refused') return;
      if (stampOf(this.keyPath()) !== this.keyStamp) this.actor.send({ type: 'redial' });
      else this.watchKey();
    }, KEY_CHECK_MS);
  }

  stop(): void {
    clearTimeout(this.keyTimer);
    this.actor.send({ type: 'stop' });
    this.socket?.close();
    this.actor.stop();
  }
}

export class Links {
  readonly ctx: Ctx;
  readonly mcp: Mcp;
  readonly opts: LinkOptions;
  private readonly dialers = new Map<string, Dialer>();

  constructor(ctx: Ctx, mcp: Mcp, opts: LinkOptions) {
    this.ctx = ctx;
    this.mcp = mcp;
    this.opts = opts;
  }

  // Dials every agent of the cluster; a removed agent's link closes, a changed one's is dialled again.
  sync(cluster: ClusterJson): void {
    const want = new Map(cluster.agents.map((a) => [a.id, a]));
    for (const [id, d] of this.dialers) {
      if (!want.has(id)) {
        d.stop();
        this.dialers.delete(id);
      }
    }
    for (const [id, agent] of want) if (!this.dialers.has(id)) this.dialers.set(id, new Dialer(this, agent));
  }

  // The live link's client; none: the call fails as unreachable, so its job tries again.
  clientOf(agent: string): AgentClient {
    const client = this.dialers.get(agent)?.client;
    if (!client) throw new CallError(0, `${agent} is not reachable`, '');
    return client;
  }

  states(): Record<string, string> {
    return Object.fromEntries([...this.dialers].map(([id, d]) => [id, d.state]));
  }

  stop(): void {
    for (const d of this.dialers.values()) d.stop();
    this.dialers.clear();
  }
}
