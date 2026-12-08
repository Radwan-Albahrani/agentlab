// The Docket link's agent end: the Docket service dials ws://agent-<id>:8790/api/docket/link with this agent's link key
// (an agent may not open connections to shared services), and both sides then call each other over that one socket.
// One link at a time: a new one replaces the old.
import { timingSafeEqual } from 'node:crypto';
import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import { peer, type Channel, type Handlers } from '@agentlab/platform/rpc/link';
import type { Client } from '@agentlab/core';
import { KEY_HEADER, LINK_PATH, REFUSED, toAgent, toDocket } from '@agentlab/core/docket-link';
import { toAgentSteer } from '@agentlab/core/docket-steer';
import type { Ctx } from '../ctx.ts';
import { readText } from '../files.ts';

export type ToDocket = Client<typeof toDocket>;
// What the service may ask of this agent.
export const SERVED = { ...toAgent, ...toAgentSteer };

// Whether `given` is the key in `file`, compared in constant time; no key file (or an empty one) lets nobody in.
export function keyMatches(file: string, given: string): boolean {
  const want = (readText(file) ?? '').trim();
  if (!want) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class DocketLink {
  private live: { client: ToDocket; close: () => void } | undefined;
  private readonly ctx: Ctx;
  private readonly onConnect: (client: ToDocket) => Promise<void>;
  handlers: Handlers<typeof SERVED> | undefined;

  constructor(ctx: Ctx, onConnect: (client: ToDocket) => Promise<void>) {
    this.ctx = ctx;
    this.onConnect = onConnect;
  }

  // The service's calls, when it is linked; undefined while it is not.
  get client(): ToDocket | undefined {
    return this.live?.client;
  }

  attach(channel: Channel, close: () => void): ToDocket {
    if (!this.handlers) throw new Error('the link has no handlers yet');
    this.live?.close();
    const client = peer(channel, SERVED, this.handlers, toDocket, {
      timeoutMs: 60_000,
      onError: (path, error) => {
        this.ctx.log.error(`docket link: ${path}:`, error);
      },
    });
    const mine = { client, close };
    this.live = mine;
    channel.onClose(() => {
      if (this.live === mine) this.live = undefined;
    });
    void this.onConnect(client).catch((error: unknown) => {
      this.ctx.log.warn('docket link: telling Docket our companions failed:', error);
    });
    return client;
  }
}

export async function serveLink(app: FastifyInstance, ctx: Ctx, link: DocketLink): Promise<void> {
  await app.register(websocket);
  app.get(LINK_PATH, { websocket: true }, (socket, req) => {
    const given = req.headers[KEY_HEADER];
    if (!keyMatches(ctx.paths.docketLinkKey, typeof given === 'string' ? given : '')) {
      socket.close(REFUSED, 'not this agent');
      return;
    }
    const channel: Channel = {
      send: (text) => {
        socket.send(text);
      },
      onMessage: (fn) => {
        socket.on('message', (data: Buffer) => {
          fn(data.toString('utf8'));
        });
      },
      onClose: (fn) => {
        socket.on('close', fn);
      },
    };
    link.attach(channel, () => {
      socket.close(1000, 'replaced');
    });
    ctx.log.info('docket link: Docket connected');
  });
}
