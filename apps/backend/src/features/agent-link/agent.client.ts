// The Docket link's agent end: the Docket service dials ws://agent-<id>:8790/api/docket/link with this agent's link key
// (an agent may not open connections to shared services), and both sides then call each other over that one socket.
// One link at a time: a new one replaces the old.
import { peer, type Channel, type Handlers } from '@agentlab/platform/rpc/link';
import type { Client } from '@agentlab/core';
import { toAgent, toDocket } from '@agentlab/core/docket-link';
import { toAgentSteer } from '@agentlab/core/docket-steer';
import type { Ctx } from '../../entry/accounts/ctx.ts';

export type ToDocket = Client<typeof toDocket>;
// What the service may ask of this agent.
export const SERVED = { ...toAgent, ...toAgentSteer };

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
