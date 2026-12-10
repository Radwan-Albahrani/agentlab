// The service's links to the agents: one per agent in cluster.json, dialled from here. Calls to an agent go through the
// live link's client; with none, they fail as unreachable and their job tries again.
import { CallError } from '@agentlab/core';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import type { Ctx } from '@/entry/docket/ctx.ts';
import type { DocketMcpApi } from '@/features/docket-mcp/index.ts';
import { AgentLinkController } from './controller.ts';
import { Dialer, type AgentClient, type LinkDeps, type LinkOptions } from './link.client.ts';

export interface LinksApi {
  // dials every agent of the cluster; a removed agent's link closes, a changed one's is dialled again
  readonly sync: (cluster: ClusterJson) => void;
  // the live link's client; none: the call fails as unreachable, so its job tries again
  readonly clientOf: (agent: string) => AgentClient;
  readonly states: () => Record<string, string>;
  readonly stop: () => void;
}

export class AgentLinks extends Context.Service<AgentLinks, LinksApi>()('agentlab/agent-link/AgentLinks') {
  static layer(ctx: Ctx, mcp: DocketMcpApi, opts: LinkOptions): Layer.Layer<AgentLinks> {
    return Layer.effect(
      AgentLinks,
      Effect.sync(() => {
        const dialers = new Map<string, Dialer>();
        const deps: LinkDeps = { ctx, opts, serve: (agent) => new AgentLinkController(ctx, mcp).handlers(agent) };
        return AgentLinks.of({
          sync: (cluster) => {
            const want = new Map(cluster.agents.map((a) => [a.id, a]));
            for (const [id, d] of dialers) {
              if (!want.has(id)) {
                d.stop();
                dialers.delete(id);
              }
            }
            for (const [id, agent] of want) if (!dialers.has(id)) dialers.set(id, new Dialer(deps, agent));
          },
          clientOf: (agent) => {
            const client = dialers.get(agent)?.client;
            if (!client) throw new CallError(0, `${agent} is not reachable`, '');
            return client;
          },
          states: () => Object.fromEntries([...dialers].map(([id, d]) => [id, d.state])),
          stop: () => {
            for (const d of dialers.values()) d.stop();
            dialers.clear();
          },
        });
      }),
    );
  }
}
