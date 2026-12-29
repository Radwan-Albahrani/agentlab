// What the one who opened a pull request is told: what to do first.
import type { Pull } from './shapes.ts';

export function joined(upper: Pull, lower: Pull, layers: readonly number[], moved: boolean): string {
  const chain = layers.map((n) => `#${n}`).join(' <- ');
  const behind = moved
    ? ` #${lower.number} has newer commits: run \`gh stack checkout ${upper.number} && gh stack rebase\`.`
    : '';
  return (
    `agentlab: #${upper.number} builds on #${lower.number}, so they are now one stack (${chain}) and ` +
    `#${upper.number}'s base is ${lower.head.ref}.${behind} Merge with \`gh stack merge ${layers.at(-1)} --yes\` when ` +
    'asked to, never one by one.'
  );
}

export function refused(upper: Pull, lower: Pull, why: string): string {
  return (
    `agentlab: no stack was made, so merge #${lower.number} before #${upper.number}. #${upper.number} builds on ` +
    `#${lower.number}, but ${why.replace(/\.+$/, '')}.`
  );
}

export function unsure(pull: Pull, among: readonly number[]): string {
  const list = among.map((n) => `#${n}`).join(' and ');
  return (
    `agentlab: stack #${pull.number} yourself if it builds on one of ${list} (set its base to that branch): they ` +
    'share the same commits with it, so nothing was changed.'
  );
}
