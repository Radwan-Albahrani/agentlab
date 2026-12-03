import type { ReactNode } from 'react';
import { useChatApps } from '../api/queries';
import { setChatApps } from '../lib/companion';

/** The app, once the hub's chat-app registry is read: every chat app's name, words and icon come from it. */
export function ChatAppsLoaded({ children }: { children: ReactNode }) {
  const { data, isError } = useChatApps();
  if (data) setChatApps(data.apps);
  return data || isError ? children : null;
}
