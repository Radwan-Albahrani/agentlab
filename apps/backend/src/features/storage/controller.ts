// The Storage page's routes: what is stored where, and the buttons that measure again, clean, retry a conversion or
// open, archive or delete a disk image.
import { Context, Effect, Layer } from 'effect';
import { route, type Route } from '@/entry/hub/routes.ts';
import { answered } from '@/core/answer.ts';
import { StorageService } from './service.ts';
import type { DiskAction } from './utils/actions.ts';
import { storage } from './utils/screens.ts';

const MANAGE = ['page.storage', 'storage.manage'];

export class StorageController extends Context.Service<StorageController, { readonly routes: readonly Route[] }>()(
  'agentlab/storage/StorageController',
  {
    make: Effect.gen(function* make() {
      const service = yield* StorageService;
      return {
        routes: [
          route('GET', '/api/storage', 'page.storage', (v) => storage(v)),
          route('POST', '/api/storage/rescan', MANAGE, (v) =>
            answered('hub.storage.rescan', service.rescan(v.hub.host)),
          ),
          route('POST', '/api/storage/cleanup', MANAGE, (v) =>
            answered('hub.storage.clean', service.clean(v.hub.host)),
          ),
          route('POST', '/api/storage/convert/([a-z0-9-]+)/retry', MANAGE, (v, m) =>
            answered('hub.storage.retry-convert', service.retryConvert(v.hub.host, v.ctx.viewer.email, m[0] ?? '')),
          ),
          route('POST', '/api/storage/disk/([a-z0-9-]+)/(peek|delete|archive)', MANAGE, (v, m) =>
            answered(
              'hub.storage.disk-image',
              service.diskImage(v.hub.host, v.ctx.viewer.email, m[0] ?? '', (m[1] ?? 'peek') as DiskAction),
            ),
          ),
        ],
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(StorageService.layer));
}
