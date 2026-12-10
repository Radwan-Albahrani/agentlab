// Status over a fake host: the real services with the parts a test names replaced (what it leaves out of the other
// features' services is never called).
import type { UtilApi } from '#agentctl/src/core/util.ts';
import { template } from '#agentctl/src/features/companions/index.ts';
import { deps } from '#agentctl/src/features/deps/index.ts';
import { hostagent } from '#agentctl/src/features/host-agent/index.ts';
import * as privileges from '#agentctl/src/features/privileges/command.ts';
import type { StacksDeployService, StacksQueuesService } from '#agentctl/src/features/stacks/index.ts';
import { convert, disks } from '#agentctl/src/features/storage/index.ts';
import { withAgentFolder } from '#agentctl/src/features/agents/index.ts';
import {
  StatusCollectService,
  type StatusCollect,
  type StatusCollectLegacy,
} from '#agentctl/src/features/status/collect.service.ts';
import { StatusCommand, type StatusLegacy } from '#agentctl/src/features/status/command.ts';
import { update } from '#agentctl/src/features/updates/index.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

export interface StatusParts {
  util?: Partial<UtilApi>;
  deploy?: Partial<typeof StacksDeployService.Service>;
  queues?: Partial<typeof StacksQueuesService.Service>;
  collect?: Partial<StatusCollect>;
  collectOutside?: Partial<StatusCollectLegacy>;
  outside?: Partial<StatusLegacy>;
}

export function statusWith(parts: StatusParts = {}) {
  const util = utilWith(parts.util);
  const deploy = (parts.deploy ?? {}) as typeof StacksDeployService.Service;
  const queues = (parts.queues ?? {}) as typeof StacksQueuesService.Service;
  const collect: StatusCollect = {
    ...StatusCollectService.make(util, deploy, {
      disks,
      convert,
      withAgentFolder,
      companionStatus: (cfg, comp) => template.status(cfg, comp),
      ...parts.collectOutside,
    }),
    ...parts.collect,
  };
  const command = StatusCommand.make(util, collect, queues, {
    dockerOk: () => privileges.dockerOk(),
    conversions: convert,
    budget: disks,
    hostagent,
    update,
    deps,
    template,
    ...parts.outside,
  });
  return { util, collect, command };
}
