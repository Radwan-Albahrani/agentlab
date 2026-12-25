// The code of every page but Needs you, by route. It imports nothing, so early.ts can start the opened page's download
// before the app itself is there.
import type { ComponentType } from 'react';

export type Load = () => Promise<{ default: ComponentType }>;

const docket: Load = () => import('@/features/docket/screens/Board');
const docketSettings: Load = () => import('@/features/docket/screens/Settings');

export const ROUTES: readonly { path: string; load: Load }[] = [
  { path: '/agents', load: () => import('@/features/agents/screens/Agents') },
  { path: '/agents/:name', load: () => import('@/features/agents/screens/Agent') },
  { path: '/agents/:name/accounts', load: () => import('@/features/sign-ins/screens/Accounts') },
  { path: '/agents/:name/models', load: () => import('@/features/models/screens/Models') },
  { path: '/agents/:name/cleanup', load: () => import('@/features/cleanup/screens/ChatCleanup') },
  { path: '/agents/:name/onboarding', load: () => import('@/features/sign-ins/screens/Onboarding') },
  { path: '/companions', load: () => import('@/features/companions/screens/Companions') },
  { path: '/companions/:name/*', load: () => import('@/features/companions/screens/Companion') },
  { path: '/companions/:name/channels/:app', load: () => import('@/features/channels/screens/Channel') },
  { path: '/channels', load: () => import('@/features/channels/screens/Channels') },
  { path: '/channels/:id', load: () => import('@/features/channels/screens/ChannelPage') },
  { path: '/people', load: () => import('@/features/channels/screens/People') },
  { path: '/docket', load: docket },
  { path: '/docket/:ref', load: docket },
  { path: '/docket/:key/settings', load: docketSettings },
  { path: '/docket/:key/settings/:page/*', load: docketSettings },
  { path: '/system', load: () => import('@/features/stacks/screens/System') },
  { path: '/activity', load: () => import('@/features/overview/screens/Activity') },
  { path: '/manage', load: () => import('@/features/agents/screens/Manage') },
  { path: '/services', load: () => import('@/features/stacks/screens/Services') },
  { path: '/config', load: () => import('@/features/stacks/screens/Configs') },
  {
    path: '/config/*',
    load: () => import('@/features/stacks/screens/Configs').then((m) => ({ default: m.ConfigFile })),
  },
  { path: '/storage', load: () => import('@/features/storage/screens/Storage') },
  { path: '/cleanup', load: () => import('@/features/cleanup/screens/Cleanup') },
  { path: '/jobs', load: () => import('@/features/jobs/screens/Jobs') },
  { path: '/secrets', load: () => import('@/features/secrets/screens/Secrets') },
  { path: '/notifications', load: () => import('@/features/push/screens/Notifications') },
  { path: '/display', load: () => import('@/features/display/screens/Display') },
  { path: '/design', load: () => import('@/features/design/screens/Design') },
];

// how much of a route is spelled out, so `/companions/:name/channels/:app` wins over `/companions/:name/*`
const fixed = (path: string) => path.split('/').filter((part) => part && !/^[:*]/.test(part)).length;

const pattern = (path: string) =>
  new RegExp(`^${path.replace(/\/\*$/, '(?:/.*)?').replaceAll(/:\w+/g, '[^/]+')}/?$`, 'i');

/** The route that `at` opens, if it is one of these. */
export const routeAt = (at: string) =>
  ROUTES.filter(({ path }) => pattern(path).test(at)).toSorted((a, b) => fixed(b.path) - fixed(a.path))[0];
