// The Docket link's agent end: the Docket service dials ws://agent-<id>:8790/api/docket/link with this agent's link key
// (an agent may not open connections to shared services), and both sides then call each other over that one socket.
// One link at a time: a new one replaces the old.
import type { Client } from '@agentlab/core';
import { toAgent, toDocket } from '@agentlab/core/docket-link';
import { toAgentSteer } from '@agentlab/core/docket-steer';
import { peer, type Channel, type Handlers } from '@agentlab/platform/rpc/link';
import { Context, Effect, Layer } from 'effect';
import type { Ctx } from '@/entry/accounts/ctx.ts';

export type ToDocket = Client<typeof toDocket>;
// What the service may ask of this agent.
export const SERVED = { ...toAgent, ...toAgentSteer };

export interface DocketLink {
  handlers: Handlers<typeof SERVED> | undefined;
  // The service's calls, when it is linked; undefined while it is not.
  readonly client: ToDocket | undefined;
  attach(channel: Channel, close: () => void): ToDocket;
}

type OnConnect = (client: ToDocket) => Promise<void>;

export class AgentLinkAgentClient extends Context.Service<
  AgentLinkAgentClient,
  { readonly open: (ctx: Ctx, onConnect: OnConnect) => DocketLink }
>()('agentlab/agent-link/AgentLinkAgentClient', {
  make: Effect.sync(() => {
    function open(ctx: Ctx, onConnect: OnConnect): DocketLink {
      let live: { client: ToDocket; close: () => void } | undefined;
      const link: DocketLink = {
        handlers: undefined,
        get client() {
          return live?.client;
        },
        attach: (channel, close) => {
          if (!link.handlers) throw new Error('the link has no handlers yet');
          live?.close();
          const client = peer(channel, SERVED, link.handlers, toDocket, {
            timeoutMs: 60_000,
            onError: (path, error) => {
              ctx.log.error(`docket link: ${path}:`, error);
            },
          });
          const mine = { client, close };
          live = mine;
          channel.onClose(() => {
            if (live === mine) live = undefined;
          });
          void onConnect(client).catch((error: unknown) => {
            ctx.log.warn('docket link: telling Docket our companions failed:', error);
          });
          return client;
        },
      };
      return link;
    }
    return { open };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
