// Which page's code the early script downloads for an address.
import { expect, test } from 'vitest';
import { routeAt } from '@/app/shell/routes';

test.each([
  ['/agents', '/agents'],
  ['/agents/', '/agents'],
  ['/agents/admin', '/agents/:name'],
  ['/agents/admin/accounts', '/agents/:name/accounts'],
  ['/companions/scout', '/companions/:name/*'],
  ['/companions/scout/reviews/12', '/companions/:name/*'],
  ['/companions/scout/channels/slack', '/companions/:name/channels/:app'],
  ['/docket/ENG-4', '/docket/:ref'],
  ['/docket/ENG/settings/labels', '/docket/:key/settings/:page/*'],
  ['/config/hub/app.toml', '/config/*'],
])('%s opens %s', (at, path) => {
  expect(routeAt(at)?.path).toBe(path);
});

test('Needs you ships with the app, and an unknown address has no page', () => {
  expect(routeAt('/')).toBeUndefined();
  expect(routeAt('/nowhere')).toBeUndefined();
  expect(routeAt('/agents/admin/nowhere')).toBeUndefined();
});
