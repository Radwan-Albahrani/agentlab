import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router';
import { ApiError } from './api/client';
import { every, startLive } from './api/live';
import { registerWorker } from './api/push';
import { App } from './App';
import { ChatAppsLoaded } from './app/ChatApps';
import { LogsProvider } from './app/logs';
import { applyKitTheme } from './theme/glass';
import { applyScheme } from './theme/mode';
import { startAgent } from './ui/agent';
import { FeedbackProvider } from './ui/feedback';
import './theme/global.css';

applyKitTheme();
applyScheme();
startAgent();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchInterval: every(10_000),
      staleTime: 3_000,
      retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 2,
    },
  },
});

startLive(queryClient);
registerWorker();

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root');

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <FeedbackProvider>
          <LogsProvider>
            <ChatAppsLoaded>
              <App />
            </ChatAppsLoaded>
          </LogsProvider>
        </FeedbackProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
