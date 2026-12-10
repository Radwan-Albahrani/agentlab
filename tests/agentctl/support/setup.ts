// Setup's services over a fake host: the real ones with the parts a test names replaced (what it leaves out of the other
// features' services is never called).
import type { UtilApi } from '#agentctl/src/core/util.ts';
import { Verified, type VerifiedApi } from '#agentctl/src/core/verified.ts';
import type { NetworkSetup } from '#agentctl/src/features/network/index.ts';
import type { StacksImages } from '#agentctl/src/features/stacks/index.ts';
import { SetupInstallService, type SetupInstall } from '#agentctl/src/features/setup/install.service.ts';
import { SetupPreflightService, type SetupPreflight } from '#agentctl/src/features/setup/preflight.service.ts';
import { TARGET, type InstallTarget } from '#agentctl/src/features/setup/utils/install.ts';
import type { PreflightHost } from '#agentctl/src/features/setup/utils/preflight.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

export interface SetupParts {
  util?: Partial<UtilApi>;
  host?: Partial<PreflightHost>;
  preflight?: Partial<SetupPreflight>;
  verified?: Partial<VerifiedApi>;
  images?: Partial<StacksImages>;
  network?: Partial<NetworkSetup>;
  target?: Partial<InstallTarget>;
}

export function setupWith(parts: SetupParts = {}) {
  const util = utilWith(parts.util);
  const preflight: SetupPreflight = {
    ...SetupPreflightService.make(util, { ...SetupPreflightService.host(util), ...parts.host }),
    ...parts.preflight,
  };
  const verified: VerifiedApi = { ...Verified.make(util), ...parts.verified };
  const images = (parts.images ?? {}) as StacksImages;
  const network = (parts.network ?? {}) as NetworkSetup;
  const install: SetupInstall = SetupInstallService.make(util, verified, preflight, images, network, {
    ...TARGET,
    ...parts.target,
  });
  return { util, preflight, verified, install };
}
