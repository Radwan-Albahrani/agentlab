// The Storage page's routes: what is stored where, and the buttons that measure again, clean, retry a conversion or
// open, archive or delete a disk image.
import { Effect } from 'effect';
import { route, type Route } from '@/entry/hub/routes.ts';
import { answered } from '@/utils/answer.ts';
import { StorageService } from './service.ts';
import type { DiskAction } from './utils/actions.ts';
import { storage } from './utils/screens.ts';

const storageService = Effect.runSync(Effect.service(StorageService).pipe(Effect.provide(StorageService.layer)));
const MANAGE = ['page.storage', 'storage.manage'];

export const STORAGE_ROUTES: readonly Route[] = [
  route('GET', '/api/storage', 'page.storage', (v) => storage(v)),
  route('POST', '/api/storage/rescan', MANAGE, (v) =>
    answered('hub.storage.rescan', storageService.rescan(v.hub.host)),
  ),
  route('POST', '/api/storage/cleanup', MANAGE, (v) => answered('hub.storage.clean', storageService.clean(v.hub.host))),
  route('POST', '/api/storage/convert/([a-z0-9-]+)/retry', MANAGE, (v, m) =>
    answered('hub.storage.retry-convert', storageService.retryConvert(v.hub.host, v.ctx.viewer.email, m[0] ?? '')),
  ),
  route('POST', '/api/storage/disk/([a-z0-9-]+)/(peek|delete|archive)', MANAGE, (v, m) =>
    answered(
      'hub.storage.disk-image',
      storageService.diskImage(v.hub.host, v.ctx.viewer.email, m[0] ?? '', (m[1] ?? 'peek') as DiskAction),
    ),
  ),
];
