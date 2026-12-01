import { useLocation, useNavigate } from 'react-router';

/** The open tab in the URL's #hash; the first tab has none, and an unknown hash opens it. `aliases` map a hash a page
 * once had (a link or a bookmark) to the tab that holds it now. */
export function useHashTab(tabs: string[], aliases: Record<string, string> = {}): [string, (tab: string) => void] {
  const { hash } = useLocation();
  const navigate = useNavigate();
  const first = tabs[0] ?? '';
  const raw = decodeURIComponent(hash.slice(1));
  const wanted = aliases[raw] ?? raw;
  const value = tabs.includes(wanted) ? wanted : first;
  return [
    value,
    (tab) => {
      void navigate({ hash: tab === first ? '' : tab }, { preventScrollReset: true });
    },
  ];
}

/** The URL's #hash as it was written (before aliases), to open the right part of a tab. */
export function useRawHash(): string {
  return decodeURIComponent(useLocation().hash.slice(1));
}
