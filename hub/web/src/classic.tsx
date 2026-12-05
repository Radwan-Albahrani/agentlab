import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router';
import { App } from './App';
import { LogsProvider } from './app/logs';
import { applyKitTheme } from './theme/glass';
import { applyScheme } from './theme/mode';
import { startAgent } from './ui/agent';
import { FeedbackProvider } from './ui/feedback';
import './theme/global.css';

// genie-react's Query, memory and timeline tools for agents, on the dev server only: a build drops the import
const Genie = import.meta.env.DEV ? lazy(() => import('genie-react').then((m) => ({ default: m.Genie }))) : null;

/** The classic hub: every page under its shell. */
export function boot(root: HTMLElement, queryClient: QueryClient) {
  applyKitTheme();
  applyScheme();
  startAgent();
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        {Genie && (
          <Suspense>
            <Genie queryClient={queryClient} />
          </Suspense>
        )}
        <BrowserRouter>
          <FeedbackProvider>
            <LogsProvider>
              <App />
            </LogsProvider>
          </FeedbackProvider>
        </BrowserRouter>
      </QueryClientProvider>
    </StrictMode>,
  );
}
