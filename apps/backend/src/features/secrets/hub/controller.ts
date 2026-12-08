// The Secrets page: the secrets this person may open (a companion's or a channel's is its owner's alone, even for an
// admin), their values and versions, and the changes to them.
import { asString as str } from '@agentlab/platform/utils/json';
import { NotFound, route, type Route } from '../../../hub/routes.ts';
import { ownSecret, secret, secrets } from './utils/page.ts';

export const SECRETS_ROUTES: readonly Route[] = [
  route('GET', '/api/secrets', 'page.secrets', (v) => secrets(v)),
  route('GET', '/api/secrets/value', 'page.secrets', (v, _m, q) => {
    const name = ownSecret(v, str(q['name']));
    try {
      return { value: v.hub.secrets.value(name) };
    } catch (error) {
      throw new NotFound(undefined, { cause: error });
    }
  }),
  route('GET', '/api/secrets/versions', 'page.secrets', (v, _m, q) => ({
    versions: v.hub.secrets.versions(ownSecret(v, str(q['name']))),
  })),
  route('POST', '/api/secrets/(save|create|delete|restore)', 'page.secrets', (v, m, b) =>
    secret(v.hub, m[0] ?? '', { ...b, name: ownSecret(v, str(b['name'])) }),
  ),
];
