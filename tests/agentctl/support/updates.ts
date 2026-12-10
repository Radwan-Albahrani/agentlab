// The update's services over a fake host: the real ones, each over the stacks' services a test names (what it leaves out
// is never called), and the command over them.
import { Steps, type StepsApi } from '#agentctl/src/core/steps.ts';
import { Treehash, type TreehashApi } from '#agentctl/src/core/treehash.ts';
import type { UtilApi } from '#agentctl/src/core/util.ts';
import { Verified, type VerifiedApi } from '#agentctl/src/core/verified.ts';
import type { ApplyCommand } from '#agentctl/src/features/apply/command.ts';
import { codeindex } from '#agentctl/src/features/code-index/index.ts';
import { template } from '#agentctl/src/features/companions/index.ts';
import { deps } from '#agentctl/src/features/deps/index.ts';
import { hostagent } from '#agentctl/src/features/host-agent/index.ts';
import { storagegc } from '#agentctl/src/features/safeguards/index.ts';
import { install } from '#agentctl/src/features/setup/index.ts';
import {
  StacksBuilderService,
  StacksCoolifyService,
  StacksDeployService,
  StacksHealthService,
  StacksImagesService,
  StacksLayoutService,
  StacksPinsService,
  StacksRenderService,
} from '#agentctl/src/features/stacks/index.ts';
import { UpdatesAgentreloadService } from '#agentctl/src/features/updates/agentreload.service.ts';
import { UpdatesCodekeyService } from '#agentctl/src/features/updates/codekey.service.ts';
import { UpdatesCommand, type UpdatesLegacy } from '#agentctl/src/features/updates/command.ts';
import { UpdatesOverlayService } from '#agentctl/src/features/updates/overlay.service.ts';
import { UpdatesReloadService } from '#agentctl/src/features/updates/reload.service.ts';
import { UpdatesRolloutService } from '#agentctl/src/features/updates/rollout.service.ts';
import { UpdatesSafeupdateService, type Probe } from '#agentctl/src/features/updates/safeupdate.service.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

export interface UpdatesParts {
  util?: Partial<UtilApi>;
  verified?: Partial<VerifiedApi>;
  treehash?: Partial<TreehashApi>;
  steps?: StepsApi;
  deploy?: Partial<typeof StacksDeployService.Service>;
  health?: Partial<typeof StacksHealthService.Service>;
  images?: Partial<typeof StacksImagesService.Service>;
  pins?: Partial<typeof StacksPinsService.Service>;
  layout?: Partial<typeof StacksLayoutService.Service>;
  render?: Partial<typeof StacksRenderService.Service>;
  apply?: Partial<typeof ApplyCommand.Service>;
  releases?: string; // the folder the launcher builds releases in
  probe?: Probe; // what heavy work looks at
  safe?: Partial<typeof UpdatesSafeupdateService.Service>;
  reload?: Partial<typeof UpdatesReloadService.Service>;
  rollout?: Partial<typeof UpdatesRolloutService.Service>;
  overlay?: Partial<typeof UpdatesOverlayService.Service>;
  legacy?: Partial<UpdatesLegacy>;
}

// The code that is not on Effect yet, as the update calls it: the real modules (a test spies on what it needs).
export const realLegacy = (): UpdatesLegacy => ({
  codeindex,
  deps,
  hostagent,
  install,
  storagegc,
  template,
  exec: () => {
    throw new Error('exec: a test names what a re-run does');
  },
  runNow: () => Promise.resolve({}),
});

// The stacks' own services over one util: for a test that lets them answer from the fake host.
export function stacksOver(util: UtilApi) {
  const treehash = Treehash.make();
  const pins = StacksPinsService.make(util);
  const builder = StacksBuilderService.make(util);
  const coolify = StacksCoolifyService.make(util);
  const layout = StacksLayoutService.make(util);
  const images = StacksImagesService.make(util, Steps.make(false), treehash, pins, builder);
  const deploy = StacksDeployService.make(util, coolify, images);
  const render = StacksRenderService.make(util, pins);
  const health = StacksHealthService.make(util, Steps.make(false), deploy, render);
  return { treehash, pins, builder, coolify, layout, images, deploy, render, health };
}

export function updatesWith(parts: UpdatesParts = {}) {
  const util = utilWith(parts.util);
  const treehash: TreehashApi = { ...Treehash.make(), ...parts.treehash };
  const steps = parts.steps ?? Steps.make(false);
  const deploy = (parts.deploy ?? {}) as typeof StacksDeployService.Service;
  const health = (parts.health ?? {}) as typeof StacksHealthService.Service;
  const images = (parts.images ?? {}) as typeof StacksImagesService.Service;
  const pins = (parts.pins ?? {}) as typeof StacksPinsService.Service;
  const layout = (parts.layout ?? {}) as typeof StacksLayoutService.Service;
  const render = (parts.render ?? {}) as typeof StacksRenderService.Service;
  const codekey = UpdatesCodekeyService.make(treehash);
  const agentreload = UpdatesAgentreloadService.make(util, treehash, { deploy, layout }, codekey);
  const safe = {
    ...UpdatesSafeupdateService.make(util, { deploy, health, layout, render }, parts.releases, parts.probe),
    ...parts.safe,
  };
  const reload = {
    ...UpdatesReloadService.make(util, steps, { deploy, layout }, codekey, agentreload),
    ...parts.reload,
  };
  const rollout = {
    ...UpdatesRolloutService.make(util, { deploy, health, images, pins, render }),
    ...parts.rollout,
  };
  const overlay = { ...UpdatesOverlayService.make(util), ...parts.overlay };
  const command = UpdatesCommand.make({
    util,
    verified: { ...Verified.make(util), ...parts.verified },
    treehash,
    steps,
    apply: (parts.apply ?? {}) as typeof ApplyCommand.Service,
    deploy,
    health,
    images,
    pins,
    renderSvc: render,
    safe,
    reload,
    rollout,
    overlay,
    makeSteps: () => steps,
    legacy: { ...realLegacy(), ...parts.legacy },
    shown: new WeakSet<object>(),
  });
  return { util, treehash, steps, codekey, agentreload, safe, reload, rollout, overlay, command };
}
