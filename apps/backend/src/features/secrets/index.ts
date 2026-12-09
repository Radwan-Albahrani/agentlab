// The secrets feature: the files under <data>/secrets (and the optional extra folder) with their versions and the Secrets
// page, on the hub; and, on the host, the applier that puts a changed file where it is used.
export { SecretsApplier } from './applier.service.ts';
export { SECRETS_ROUTES } from './controller.ts';
export {
  EXTRA_PREFIX,
  Secrets,
  SecretStore,
  VERSIONS_KEPT,
  type Extra,
  type MapEntry,
  type SecretRow,
  type SecretsOptions,
} from './service.ts';
export { companionKeys, readMap, type SecretsState } from './utils/apply.ts';
export { COMPANION_UID } from './utils/owner.ts';
export { effect, kinds, secrets } from './utils/page.ts';
