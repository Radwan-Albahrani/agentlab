import { createContext, useContext } from 'react';
import type { ChatAppId } from '../../api/types';
import { type ChatApp, chatApp } from '../../lib/companion';

/** The companion page's chat app, so its parts name Slack or Telegram without passing it through every prop. */
export const ChatAppContext = createContext<ChatAppId | undefined>(undefined);

export const useChatApp = (): ChatApp => chatApp(useContext(ChatAppContext));
