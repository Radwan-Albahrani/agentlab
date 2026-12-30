// The chat commands code answers: what a person types (command-word.ts) and, where `rest` is set, what their agent may
// hand over for them when they asked in plain words (the outbox's "command" item). `owner`: the owner's alone.
// A new command goes here.
export const COMMANDS = {
  status: { usage: '/status', does: 'how reviews and tasks stand', rest: '', owner: false },
  btw: {
    usage: '/btw <question>',
    does: 'asked on the side in a task thread, without interrupting it',
    rest: null,
    owner: false,
  },
  watch: {
    usage: '/watch <PR link> [4h]',
    does: 'watch a pull request to production',
    rest: '<PR link> [4h]',
    owner: false,
  },
  assign: {
    usage: '/assign @Name <project>',
    does: "set the project a person's requests open in (auto takes it back)",
    rest: '@Name [<project>|auto]',
    owner: true,
  },
} as const;

type Name = keyof typeof COMMANDS;
export type HandedName = { [K in Name]: (typeof COMMANDS)[K]['rest'] extends null ? never : K }[Name];

export const handedName = (name: string): name is HandedName =>
  Object.hasOwn(COMMANDS, name) && COMMANDS[name as Name].rest !== null;

export const HANDED_NAMES: readonly HandedName[] = Object.keys(COMMANDS).filter(handedName);
