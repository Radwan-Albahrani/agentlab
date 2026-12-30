// What the hand-over decides on its own: which calls are builds, what a build run is named and what it takes from the
// caller's environment.
import { basename } from 'node:path';
import { sha256Hex } from '@agentlab/platform/utils/hash';

// The variables a build tool reads; everything else comes from the agent's container and its shell files.
const FORWARDED =
  /^(PATH|CI|LANG|LC_ALL|TZ|CC|CXX|RUSTFLAGS|NDK_HOME|JAVA_HOME|JAVA_OPTS|GRADLE_OPTS|GRADLE_USER_HOME|MAVEN_OPTS|NODE_ENV|NODE_OPTIONS|NODE_PATH|NODE_BINARY|(ORG_GRADLE_PROJECT|ANDROID|EXPO|EAS|SENTRY|REACT_NATIVE|CARGO|CMAKE)_.+)$/;

export function forwarded(env: Record<string, string | undefined>, also: readonly string[] = []) {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || /[\n\r]/.test(value)) continue;
    if (FORWARDED.test(name) || also.includes(name)) out[name] = value;
  }
  return out;
}

// The tool's own arguments out of the command as it was about to run: after gradle's main class or jar, when a JVM.
export function toolArgs(argv: readonly string[]): string[] {
  if (basename(argv[0] ?? '') !== 'java') return argv.slice(1);
  const main = argv.findIndex(
    (a) => a === 'org.gradle.wrapper.GradleWrapperMain' || a === 'org.gradle.launcher.GradleMain',
  );
  if (main >= 0) return argv.slice(main + 1);
  const jar = argv.indexOf('-jar');
  return argv.slice(jar >= 0 ? jar + 2 : 1);
}

const NOTHING_TO_BUILD = new Set(['--version', '-v', '--help', '-h', '-?', '--stop', '--status']);
const WATCHES = new Set(['--continuous', '-t', '--watch']); // never ends: it would hold the queue
// gradle's tasks that only report
const REPORTS = new Set(
  'help tasks projects properties dependencies dependencyInsight buildEnvironment javaToolchains wrapper'.split(' '),
);
// gradle's options whose next word is theirs, not a task
const TAKES_VALUE = new Set(
  '-p --project-dir -g --gradle-user-home -I --init-script -x --exclude-task -c --settings-file -b --build-file --max-workers --include-build --project-cache-dir --console --configuration --dependency'.split(
    ' ',
  ),
);

// A call that stays in the agent: it asks or stops something, or never ends.
export function isQuick(tool: string, args: readonly string[]): boolean {
  if (args.some((a) => NOTHING_TO_BUILD.has(a) || WATCHES.has(a))) return true;
  if (tool !== 'gradle') return false;
  const tasks = args.filter((a, i) => !a.startsWith('-') && !TAKES_VALUE.has(args[i - 1] ?? ''));
  return tasks.length > 0 && tasks.every((t) => REPORTS.has(t.slice(t.lastIndexOf(':') + 1)));
}

// The same build started again gets the same name, so it joins the one running.
export function gateName(tool: string, cwd: string, args: readonly string[]): string {
  const folder = basename(cwd)
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 30);
  return `${folder || 'build'}-${sha256Hex(JSON.stringify([tool, cwd, args]), 10)}`;
}
