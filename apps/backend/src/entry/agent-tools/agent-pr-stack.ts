// agent-pr-stack --url <pull request> | --branch <branch> [--repo <owner/repo>] | --hook
import { parseArgs } from 'node:util';
import { Effect } from 'effect';
import { hookAnswer, hookOpened, PrStacksService, prStacksLayer } from '@/features/pr-stacks/index.ts';

const { values } = parseArgs({
  options: { url: { type: 'string' }, branch: { type: 'string' }, repo: { type: 'string' }, hook: { type: 'boolean' } },
});
const dir = process.cwd();
const opened = values.hook
  ? hookOpened(await Bun.stdin.text())
  : values.url === undefined
    ? { dir, branch: values.branch ?? '', ...(values.repo ? { repo: values.repo } : {}) }
    : { dir, url: values.url };
if (opened) {
  const note = await Effect.runPromise(
    Effect.flatMap(Effect.service(PrStacksService), (stacks) => stacks.after(opened)).pipe(
      Effect.provide(prStacksLayer()),
    ),
  );
  if (note) (values.hook ? process.stdout : process.stderr).write(`${values.hook ? hookAnswer(note) : note}\n`);
}
process.exit(0);
