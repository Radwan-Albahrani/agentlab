// One agent's link as the service holds it: its WebSocket, dialled from here (an agent may not open connections to
// shared services) and driven by the link machine; its calls go through the live client.
import type { Client } from '@agentlab/core';
import { KEY_HEADER, LINK_PATH, REFUSED, toAgent, toDocket } from '@agentlab/core/docket-link';
import { toAgentSteer } from '@agentlab/core/docket-steer';
import { peer, type Channel, type Handlers } from '@agentlab/platform/rpc/link';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createActor, type Actor as XActor } from 'xstate';
import type { Ctx } from '../../entry/docket/ctx.ts';
import { linkMachine } from './machine.ts';
import { stampOf } from './utils/stamp.ts';

// What an agent serves on the link: the calls of docket-link.ts and the owner's steer of a running issue.
export const AGENT_CALLS = { ...toAgent, ...toAgentSteer };
export type AgentClient = Client<typeof AGENT_CALLS>;

export interface LinkOptions {
  secrets: string; // the service's secrets folder: links/<agent>.key
  url?: (agent: ClusterJson['agents'][number]) => string;
  onLive?: (agent: string) => void;
  timeoutMs?: number;
}

// What a link needs of the service: its Ctx, its options, and what it serves the agent.
export interface LinkDeps {
  ctx: Ctx;
  opts: LinkOptions;
  serve: (agent: string) => Handlers<typeof toDocket>;
}

const KEY_CHECK_MS = 30_000; // a refused link looks for a new key this often

export class Dialer {
  readonly actor: XActor<typeof linkMachine>;
  client: AgentClient | undefined;
  private socket: WebSocket | undefined;
  private keyStamp = '';
  private keyTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly agent: ClusterJson['agents'][number];
  private readonly deps: LinkDeps;

  constructor(deps: LinkDeps, agent: ClusterJson['agents'][number]) {
    this.deps = deps;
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
    return join(this.deps.opts.secrets, 'links', `${this.agent.id}.key`);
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
    const url = this.deps.opts.url?.(this.agent) ?? `ws://${this.agent.hostname}:8790${LINK_PATH}`;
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
      const client = peer(channel, toDocket, this.deps.serve(this.agent.id), AGENT_CALLS, {
        timeoutMs: this.deps.opts.timeoutMs ?? 120_000,
        onError: (path, error) => {
          this.deps.ctx.log.error(`link ${this.agent.id} ${path}:`, error);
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
          this.deps.ctx.log.info(`link ${this.agent.id} is live`);
          this.deps.opts.onLive?.(this.agent.id);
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
