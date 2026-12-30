// `shared-build run|runs|log|cancel|gate`: what the caller typed, and how a run reads in a list.
import { parseArgs } from 'node:util';
import { RUN_NAME, type RunState } from '@agentlab/core/build-runs';
import { BUILD_KEY } from '@agentlab/core/build-rules';
import { bytesText, sizeOf } from '@agentlab/core/size-rules';
import { errorText } from '@agentlab/platform/utils/text';

export const RUNS_USAGE = `shared-build run <name> [--memory 8g] [--key <key> --file <path>] [--env NAME] [--detach] -- <command...>
  a long build in a container of its own beside this one, which updates and restarts don't stop. It runs in this folder
  with your files and tools; the same name while it runs follows that one. --key with --file hands the file in after.
shared-build runs                  what runs, and what ended lately
shared-build log <name> [-f]       its output
shared-build cancel <name>         stop it

exit codes: the command's own, 5 build runs are off here (run the command yourself), 130 cancelled, 1 an error`;

export const RUNS_COMMANDS = new Set(['run', 'runs', 'log', 'cancel', 'gate']);

export interface Wanted {
  name: string;
  command: string[];
  memoryMb?: number;
  key?: string;
  file?: string;
  env: string[];
  detach: boolean;
}

export function wanted(args: string[]): Wanted | { error: string } {
  const cut = args.indexOf('--');
  if (cut < 0 || cut === args.length - 1) return { error: 'run needs `-- <command...>`' };
  let parsed;
  try {
    parsed = parseArgs({
      args: args.slice(0, cut),
      allowPositionals: true,
      options: {
        memory: { type: 'string' },
        key: { type: 'string' },
        file: { type: 'string' },
        env: { type: 'string', multiple: true, default: [] },
        detach: { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    return { error: errorText(error) };
  }
  const { values, positionals } = parsed;
  const [name = '', ...more] = positionals;
  if (!RUN_NAME.test(name) || more.length) return { error: 'run takes one name: letters, digits, . _ -' };
  if (Boolean(values.key) !== Boolean(values.file)) return { error: '--key and --file go together' };
  if (values.key && !BUILD_KEY.test(values.key)) return { error: 'a key is 40 to 128 lowercase hex characters' };
  let memoryMb: number | undefined;
  if (values.memory !== undefined) {
    memoryMb = Math.floor((sizeOf(values.memory) ?? 0) / 2 ** 20);
    if (memoryMb < 64) return { error: '--memory is a size of at least 64m, e.g. 8g' };
  }
  return {
    name,
    command: args.slice(cut + 1),
    ...(memoryMb !== undefined && { memoryMb }),
    ...(values.key && values.file ? { key: values.key, file: values.file } : {}),
    env: values.env,
    detach: values.detach,
  };
}

function age(ms: number): string {
  const min = Math.floor((Date.now() - ms) / 60_000);
  if (min < 60) return `${min} min`;
  return min < 48 * 60 ? `${Math.floor(min / 60)} h` : `${Math.floor(min / 1440)} d`;
}

export function runLine(s: RunState): string {
  const memory = s.state === 'running' && s.memoryMb ? `${bytesText(s.memoryMb * 2 ** 20)} of ` : '';
  const exit = s.exit === undefined ? '' : ` (exit ${s.exit})`;
  const line = [s.name, `${s.state}${exit}`, age(s.createdMs), `${memory}${bytesText(s.limitMb * 2 ** 20)}`, s.note];
  return line.filter(Boolean).join('  ');
}
