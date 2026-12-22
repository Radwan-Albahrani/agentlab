import { QueryClient } from '@tanstack/react-query';
import { ApiError } from '@/shared/api/client';
import { readFirst } from '@/shared/api/first';
import { every, startLive } from '@/shared/api/live';
import { registerWorker } from '@/features/push';
import { boot } from './boot';
import { openPage } from './shell/pages';

const DAY_MS = 24 * 3600_000;

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchInterval: every(10_000),
      // live updates and polling keep what is shown fresh: a page switch or a return to the app shows what it has
      staleTime: 15_000,
      gcTime: DAY_MS, // a page opened before shows at once what it had, and reads the new behind it
      refetchOnWindowFocus: false, // coming back reads the shown queries once (startLive), not twice
      retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 2,
    },
  },
});

readFirst();
startLive(queryClient);
registerWorker();

const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('index.html has no #root');
await openPage(location.pathname);
boot(root, queryClient);
