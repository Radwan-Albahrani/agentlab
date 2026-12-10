// channel: change the owner's channels (their chat-app connections, run by their channels service) and which of this
// agent's companions listen on each. Like `companion`, every change is a request file the host's watcher acts on.
import { adapter, CHAT_APPS, isChatApp } from '@agentlab/core/chat-apps';
import { newRequestId, type ChannelRequest } from '@agentlab/platform/requests';
import type { Deps } from '@/features/companions/index.ts';
import { attachFlags, channelId, companionName, fail, USAGE } from './utils/command.ts';
import { APIS, check, type Apis } from './utils/tokens.ts';

// How a change reaches the host: the `companion` command's request file and its answer, and naming a new bot.
export interface HostAsker {
  request(request: ChannelRequest, waitS: number): Promise<unknown>;
  botMade(name: string): Promise<void>;
}

export class ChannelCommand {
  private readonly d: Deps;
  private readonly asker: HostAsker;
  private readonly apis: Apis;
  private readonly fetcher: typeof fetch;

  constructor(deps: Deps, asker: HostAsker, apis = APIS, fetcher: typeof fetch = fetch) {
    this.d = deps;
    this.asker = asker;
    this.apis = apis;
    this.fetcher = fetcher;
  }

  private base(id: string): { id: string; channel: string; at: number } {
    return { id: newRequestId(), channel: channelId(id), at: Date.now() };
  }

  private async ask(request: ChannelRequest, waitS = this.d.waitS): Promise<void> {
    await this.asker.request(request, waitS);
  }

  async add(id: string, app: string, label: string): Promise<void> {
    if (!isChatApp(app)) fail(`app must be one of ${CHAT_APPS.join(', ')}`);
    await this.ask({ ...this.base(id), action: 'channel-create', app, label: label || app }, this.d.createWaitS);
    const link = app === 'slack' ? '(`companion manifest <companion>` prints the one-click link)' : '';
    const steps = adapter(app).setup(id, label || adapter(app).name, link);
    if (steps) this.d.out(`${steps}\n\n`);
    this.d.out(
      `Next: \`channel secret ${id} <key>\` for each of its secrets, then \`channel attach ${id} <companion>\`.\n`,
    );
  }

  // Checked with its app first; what it learned is said, never the value.
  async secret(id: string, key: string): Promise<void> {
    if (this.d.stdinIsTTY) this.d.err(`paste the value for ${key}, then press Ctrl-D:\n`);
    const value = (await this.d.readStdin()).trim();
    if (!value) fail('empty value; nothing was set');
    const checked = await check(key, value, this.apis, this.fetcher);
    if (!checked.ok) fail(`${key} refused: ${checked.why}; nothing was set`);
    this.d.out(`${key}: ${checked.said}\n`);
    await this.ask({ ...this.base(id), action: 'channel-secret', key, value });
    await this.ask({ ...this.base(id), action: 'channel-restart' });
  }

  async main(argv: readonly string[]): Promise<number> {
    const [command = '', id = '', ...rest] = argv;
    switch (command) {
      case 'add': {
        const [app = '', flag, label = ''] = rest;
        if (!id || !app || (flag !== undefined && (flag !== '--label' || !label)) || rest.length > 3) break;
        await this.add(id, app, label);
        return 0;
      }
      case 'secret':
        if (argv.length !== 3) break;
        await this.secret(id, rest[0] ?? '');
        return 0;
      case 'attach': {
        const [companion = '', ...flags] = rest;
        if (!id || !companion) break;
        const name = companionName(companion);
        await this.ask(
          { ...this.base(id), action: 'channel-attach', companion: name, ...attachFlags(flags) },
          this.d.createWaitS,
        );
        await this.asker.botMade(name);
        return 0;
      }
      case 'detach':
        if (argv.length !== 3) break;
        await this.ask(
          { ...this.base(id), action: 'channel-detach', companion: companionName(rest[0] ?? '') },
          this.d.createWaitS,
        );
        return 0;
      case 'pause':
      case 'resume':
      case 'restart':
        if (argv.length !== 2) break;
        await this.ask({ ...this.base(id), action: `channel-${command}` });
        return 0;
      case 'remove':
        if (argv.length !== 2) break;
        await this.ask({ ...this.base(id), action: 'channel-remove' }, this.d.createWaitS);
        return 0;
      default:
        break;
    }
    this.d.err(USAGE);
    return 2;
  }
}
