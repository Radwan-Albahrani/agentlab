// The secrets feature, the hub's side: the files under <data>/secrets (and the optional extra folder), with their
// versions, and the Secrets page.
export { SECRETS_ROUTES } from './controller.ts';
export { effect, kinds, secrets } from './utils/page.ts';
export { COMPANION_UID } from './utils/owner.ts';
export { EXTRA_PREFIX, Secrets, VERSIONS_KEPT, type Extra, type MapEntry, type SecretRow } from './service.ts';
