// What the watches run on, from the agent's Accounts app: its context and runs.db, its chats, T3, connectors, GitHub,
// the watch queue and workspace (utils/engine.ts WatchDeps). The Accounts app builds it once; tests give theirs.
import { Context } from 'effect';
import type { WatchDeps } from './engine.ts';

export class WatchHost extends Context.Service<WatchHost, WatchDeps>()('agentlab/watches/WatchHost') {}
