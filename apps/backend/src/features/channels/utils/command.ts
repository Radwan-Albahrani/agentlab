// The `channel` command's words: its usage, the checks of what is typed (a channel id, a companion's name, attach's
// flags) and how a run of it ends.
import { CHAT_APPS } from '@agentlab/core/chat-apps';
import { COMPANION_NAME } from '@agentlab/core/names';
import { ChannelId, triggerProblem } from '@agentlab/core/channels';
import { Exit } from '../../../agent-tools/companion/command.ts';
import type { ChannelCommand } from '../cli.ts';

export const USAGE = `channel: your owner's chat-app connections (channels), run by their channels service, and which of your
companions listen on each. The hub's Channels page shows them all with their state.
  channel add <id> <${CHAT_APPS.join('|')}> [--label "Name"]
                                                  a new channel (id: lowercase letters, digits and dashes); then set
                                                  its secrets and attach a companion
  channel secret <id> <key>                       set one of its secrets (the value is read from stdin, never the
                                                  command line): checked with the app first (it says what the
                                                  token is, or why it is refused), then stored, then it reconnects
  channel attach <id> <companion> [--name "Name"] [--default] [--trigger /word]... [--access <person id>]...
                                                  a companion of yours listens there: --default answers what addresses
                                                  nobody, --trigger calls it (default /<companion>), --access lets
                                                  that person give it work; again to change them
  channel detach <id> <companion>                 it stops listening there
  channel pause|resume|restart <id>               stop listening, listen again, or reconnect
  channel remove <id>                             remove it (a WhatsApp one logs its phone out; secrets are archived)
`;

export function fail(message: string): never {
  throw new Exit(`channel: ${message}`);
}

export function channelId(id: string): string {
  if (!ChannelId.safeParse(id).success) fail(`'${id}': a channel id is 2-41 lowercase letters, digits and dashes`);
  return id;
}

export function companionName(name: string): string {
  if (!COMPANION_NAME.test(name)) fail(`'${name}' is no companion name`);
  return name;
}

export interface AttachFlags {
  name: string;
  default: boolean;
  triggers: string[];
  access: string[];
}

// attach's flags; an unknown one or one without its value prints the usage.
export function attachFlags(rest: readonly string[]): AttachFlags {
  const out: AttachFlags = { name: '', default: false, triggers: [], access: [] };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i] ?? '';
    if (flag === '--default') {
      out.default = true;
      continue;
    }
    const value = rest[++i];
    if (value === undefined) throw new Exit(USAGE);
    if (flag === '--name') out.name = value;
    else if (flag === '--trigger') out.triggers.push(value);
    else if (flag === '--access') out.access.push(value);
    else throw new Exit(USAGE);
  }
  const bad = triggerProblem(out.triggers);
  if (bad) fail(bad);
  return out;
}

// What a run of the command exits with: an Exit's code (its message on stderr), 0, or the usage's 2.
export async function run(
  command: ChannelCommand,
  argv: readonly string[],
  err: (text: string) => void,
): Promise<number> {
  try {
    return await command.main(argv);
  } catch (error) {
    if (error instanceof Exit) {
      err(`${error.message.trimEnd()}\n`);
      return error.code;
    }
    throw error;
  }
}
