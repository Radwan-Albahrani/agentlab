// Doctor's services over a fake host: the real ones with the parts a test names replaced (the rest answers as the host
// does, so name what the check reads). What a test leaves out of the other features' services is never called.
import { Lock, type LockApi } from '#agentctl/src/core/lock.ts';
import type { UtilApi } from '#agentctl/src/core/util.ts';
import type { ApplyCommand } from '#agentctl/src/features/apply/command.ts';
import { DoctorCommand } from '#agentctl/src/features/doctor/command.ts';
import { DoctorHostService } from '#agentctl/src/features/doctor/host.service.ts';
import { DoctorNetworkService } from '#agentctl/src/features/doctor/network.service.ts';
import { DoctorProbeService, type DoctorProbe } from '#agentctl/src/features/doctor/probe.service.ts';
import { DoctorSafeguardsService } from '#agentctl/src/features/doctor/safeguards.service.ts';
import { DoctorStacksService } from '#agentctl/src/features/doctor/stacks.service.ts';
import { DoctorStorageService } from '#agentctl/src/features/doctor/storage.service.ts';
import { DoctorWslService } from '#agentctl/src/features/doctor/wsl.service.ts';
import type {
  StacksCoolifyService,
  StacksDeployService,
  StacksHealthService,
  StacksPinsService,
  StacksQueuesService,
} from '#agentctl/src/features/stacks/index.ts';
import type { UpdatesCommand } from '#agentctl/src/features/updates/command.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

export interface DoctorParts {
  util?: Partial<UtilApi>;
  probe?: Partial<DoctorProbe>;
  lock?: Partial<LockApi>;
  deploy?: Partial<typeof StacksDeployService.Service>;
  pins?: Partial<typeof StacksPinsService.Service>;
  queues?: Partial<typeof StacksQueuesService.Service>;
  coolify?: Partial<typeof StacksCoolifyService.Service>;
  health?: Partial<typeof StacksHealthService.Service>;
  apply?: Partial<typeof ApplyCommand.Service>;
  updates?: Partial<typeof UpdatesCommand.Service>;
}

export function doctorWith(parts: DoctorParts = {}) {
  const util = utilWith(parts.util);
  const probe: DoctorProbe = { ...DoctorProbeService.make(util), ...parts.probe };
  const wsl = DoctorWslService.make(util);
  const storage = DoctorStorageService.make(util, probe);
  const deploy = (parts.deploy ?? {}) as typeof StacksDeployService.Service;
  const pins = (parts.pins ?? {}) as typeof StacksPinsService.Service;
  const health = (parts.health ?? {}) as typeof StacksHealthService.Service;
  const host = DoctorHostService.make(util, probe, wsl, storage);
  const safeguards = DoctorSafeguardsService.make(util, probe, { ...Lock.make(), ...parts.lock });
  const network = DoctorNetworkService.make(util, probe, deploy, pins);
  const stacks = DoctorStacksService.make(
    util,
    probe,
    deploy,
    (parts.queues ?? {}) as typeof StacksQueuesService.Service,
    (parts.coolify ?? {}) as typeof StacksCoolifyService.Service,
  );
  const command = DoctorCommand.make(
    util,
    probe,
    host,
    storage,
    safeguards,
    network,
    stacks,
    deploy,
    health,
    (parts.apply ?? {}) as typeof ApplyCommand.Service,
    (parts.updates ?? {}) as typeof UpdatesCommand.Service,
  );
  return { util, probe, wsl, storage, host, safeguards, network, stacks, command };
}
