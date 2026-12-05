// What each chat app's transport (@agentlab/chat-adapters) gets from the companion: who it is, its secrets, files and
// store, and the companion's own decisions about handling (its settings: who may give work, the trigger, features).
// Each decision reads config when asked, so a setting changed on the hub applies at once.
import type { ChannelContext } from '@agentlab/chat-adapters';
import type { ChatApp } from '@agentlab/cluster';
import * as config from '../config.ts';

export function channelContext(app: ChatApp): ChannelContext {
  return {
    app,
    id: config.ID,
    name: config.NAME,
    log: config.log,
    secret: config.SECRET,
    files: config.FILES,
    agentFiles: config.AGENT_FILES,
    store: config.COMP,
    policy: {
      owner: () => config.ownerIn(app),
      learnOwner: (uid) => {
        config.learnOwner(app, uid);
      },
      hasAccess: (uid) => config.hasAccess(uid),
      accessList: () => config.accessList(),
      giveAccess: (uid, on) => config.giveAccess(uid, on),
      dryRun: () => config.dryRun(),
      feature: (key) => config.feature(app, key),
      replaceChannel: (old, next) => config.replaceChannel(old, next),
      guestHold: () => config.GUEST_HOLD,
      triggers: () => [],
    },
  };
}
