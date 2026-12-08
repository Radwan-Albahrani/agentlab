import type { QueryClient } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiProvider } from './api/provider';
import { BrowserRouter } from 'react-router';
import { applyScheme } from './ds/mode';
import { applyHubTheme } from './ds/theme';
import { guardSheets } from './shell/history';
import { Shell } from './shell/Shell';
import './ds/hub.css';

/** Safari's bars take the page's colour: the grouped background. */
function paintBars() {
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))
    meta.content = meta.media.includes('dark') ? '#000000' : '#f2f2f7';
}

/** The hub: its shell and screens on the API and its live updates. */
export function boot(root: HTMLElement, queryClient: QueryClient) {
  applyHubTheme();
  applyScheme();
  paintBars();
  guardSheets();
  createRoot(root).render(
    <StrictMode>
      <ApiProvider client={queryClient}>
        <BrowserRouter>
          <Shell />
        </BrowserRouter>
      </ApiProvider>
    </StrictMode>,
  );
}
