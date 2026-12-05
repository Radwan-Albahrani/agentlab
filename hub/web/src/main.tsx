import { QueryClient } from '@tanstack/react-query';
import { ApiError } from './api/client';
import { every, startLive } from './api/live';
import { registerWorker } from './api/push';
import { inNext, nextChosen } from './lib/nextHub';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchInterval: every(10_000),
      // live updates and polling keep what is shown fresh: a page switch or a return to the app shows what it has
      staleTime: 15_000,
      refetchOnWindowFocus: false, // coming back reads the shown queries once (startLive), not twice
      retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 2,
    },
  },
});

startLive(queryClient);
registerWorker();

const root = document.querySelector('#root');
if (!root) throw new Error('index.html has no #root');

// the new hub and the classic one load apart, so each first page downloads only its own code
if (!inNext() && nextChosen() && location.pathname === '/') history.replaceState(null, '', '/next');
if (inNext())
  void import('./next/boot').then((m) => {
    m.boot(root, queryClient);
  });
else
  void import('./classic').then((m) => {
    m.boot(root, queryClient);
  });
