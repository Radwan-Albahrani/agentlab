// The service's links to the agents: one per agent in cluster.json, dialled from here. Calls to an agent go through the
// live link's client; with none, they fail as unreachable and their job tries again.
import { CallError } from '@agentlab/core';
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Ctx } from '../../entry/docket/ctx.ts';
import type { Mcp } from '../../docket/mcp/server.ts';
import { AgentLinkController } from './controller.ts';
import { Dialer, type AgentClient, type LinkDeps, type LinkOptions } from './link.client.ts';

export class Links {
  readonly ctx: Ctx;
  readonly mcp: Mcp;
  readonly opts: LinkOptions;
  private readonly dialers = new Map<string, Dialer>();
  private readonly deps: LinkDeps;

  constructor(ctx: Ctx, mcp: Mcp, opts: LinkOptions) {
    this.ctx = ctx;
    this.mcp = mcp;
    this.opts = opts;
    this.deps = { ctx, opts, serve: (agent) => new AgentLinkController(ctx, mcp).handlers(agent) };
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
    for (const [id, agent] of want) if (!this.dialers.has(id)) this.dialers.set(id, new Dialer(this.deps, agent));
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
