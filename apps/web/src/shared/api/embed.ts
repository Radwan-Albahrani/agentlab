import type { HubMessage } from '@agentlab/core/t3-frontend';
import { T3_APP_ORIGIN } from '@agentlab/core/embed-rules';
import { asksEmbed, EMBED_KEY } from '@/shared/utils/embed';

/** Whether the hub is framed by the T3 desktop's frontend: `?embed=t3` once, then for as long as this tab lives. */
export function embedded(): boolean {
  const asked = asksEmbed(window.location.search);
  try {
    if (asked) sessionStorage.setItem(EMBED_KEY, '1');
    return asked || sessionStorage.getItem(EMBED_KEY) === '1';
  } catch {
    return asked; // storage blocked: only the address says
  }
}

/** Tells the frame; delivered only when it is the desktop's origin. */
export function tellParent(message: HubMessage): void {
  if (window.parent !== window) window.parent.postMessage(message, T3_APP_ORIGIN);
}
