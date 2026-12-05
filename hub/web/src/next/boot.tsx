import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { applyScheme } from '../theme/mode';
import { applyHubTheme } from './ds/theme';
import { Shell } from './shell/Shell';
import './ds/next.css';

/** Safari's bars take the page's colour: the new hub's grouped background, not the classic one's. */
function paintBars() {
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))
    meta.content = meta.media.includes('dark') ? '#000000' : '#f2f2f7';
}

/** The new hub: its own shell and screens under /next, on the same API and live updates as the classic one. */
export function boot(root: HTMLElement, queryClient: QueryClient) {
  applyHubTheme();
  applyScheme();
  paintBars();
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <Shell />
        </BrowserRouter>
      </QueryClientProvider>
    </StrictMode>,
  );
}
