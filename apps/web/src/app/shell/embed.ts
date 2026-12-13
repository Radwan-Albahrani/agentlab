import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { showScheme } from '@agentlab/ui/mode';
import { embedded, tellParent } from '@/shared/api/embed';
import { fromParent, shownPath } from '@/shared/utils/embed';

/** In embed mode (framed by the T3 desktop's frontend), tells the frame where the page is, its title and its Needs-you
 * count, and follows the frame's look and the pages it sends us to. Outside embed mode it does nothing. */
export function useEmbedBridge(title: string, badge: number): boolean {
  const on = embedded();
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  useEffect(() => {
    if (!on) return;
    tellParent({ source: 'agentlab', type: 'ready' });
    const listen = (e: MessageEvent) => {
      const m = fromParent(e.origin, e.data);
      if (m?.type === 'theme') showScheme(m.scheme);
      else if (m?.type === 'go') void navigate(m.path);
    };
    window.addEventListener('message', listen);
    return () => {
      window.removeEventListener('message', listen);
    };
  }, [on, navigate]);
  useEffect(() => {
    if (on) tellParent({ source: 'agentlab', type: 'navigate', path: shownPath(pathname, search, hash) });
  }, [on, pathname, search, hash]);
  useEffect(() => {
    // the frame ignores a title that starts with '/'
    if (on) tellParent({ source: 'agentlab', type: 'title', title: title.startsWith('/') ? title.slice(1) : title });
  }, [on, title]);
  useEffect(() => {
    if (on) tellParent({ source: 'agentlab', type: 'badge', count: badge });
  }, [on, badge]);
  return on;
}
