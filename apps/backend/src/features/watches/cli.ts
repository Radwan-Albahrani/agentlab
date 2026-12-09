// The `watch` command: the owner's PR watches from T3, through the Accounts app on loopback with the agent's Accounts
// key (the same owner routes the hub uses). A watch started here posts to no chat app. Allowing a watch's plan (the
// connectors its checks read, a release call that isn't read-only), a merge or an undo is the owner's, signed by the hub
// or their chat app, so never from here.
import type { ActInput } from '@agentlab/core/watch';
import { BY, failure, hoursOf, line, pick, USAGE, type WatchCalls } from './utils/command.ts';

export class Command {
  private readonly api: WatchCalls;

  constructor(api: WatchCalls) {
    this.api = api;
  }

  // -> what to print; throws with what went wrong.
  async watch(args: string[], now = Date.now() / 1000): Promise<string> {
    const [verb = '', target = '', ...rest] = args;
    if (!verb || verb === 'help' || verb === '--help') return USAGE;
    if (verb === 'list') {
      const { watches } = await this.api.list({});
      return watches.length ? watches.map((w) => line(w, now)).join('\n') : 'No watches yet.';
    }
    if (verb === 'confirm')
      throw new Error('a watch’s plan is allowed by the owner, on the hub or with its button in chat');
    const simple = ['stop', 'check', 'retry'] as const;
    if ((simple as readonly string[]).includes(verb) || verb === 'extend' || verb === 'answer') {
      if (!target) throw new Error(`watch ${verb} needs a watch\n${USAGE}`);
      const { id } = pick((await this.api.list({})).watches, target);
      let input: ActInput;
      if (verb === 'extend') input = { id, action: 'extend', hours: hoursOf(rest[0]) ?? 1, by: BY };
      else if (verb === 'answer') {
        if (!rest.length) throw new Error('watch answer needs how you check production');
        input = { id, action: 'answer', text: rest.join(' '), by: BY };
      } else input = { id, action: verb as (typeof simple)[number], by: BY };
      return (await this.api.act(input)).message;
    }
    const hours = hoursOf(target || undefined);
    const r = await this.api.start({ pr: verb, by: BY, ...(hours !== undefined && { hours }) });
    if (r.again) return `Already watching ${r.repo}#${r.number} (${r.id}).`;
    return `Watching ${r.repo}#${r.number} to production, then ${r.hours} h of checks that it does what it says: ${r.id}. Reading its claims now; watch list or the hub's agent page shows it.`;
  }

  // The command's run: 0 or 1, what went wrong on stderr.
  async run(args: string[], out: (t: string) => void, err: (t: string) => void): Promise<number> {
    try {
      out(`${await this.watch(args)}\n`);
      return 0;
    } catch (error) {
      err(`watch: ${failure(error)}\n`);
      return 1;
    }
  }
}
