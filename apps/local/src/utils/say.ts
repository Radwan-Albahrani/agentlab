// What the CLI tells the person: the connector box (address, token, the hub link) and one-line results.
import { box, log } from '@clack/prompts';
import { connectorLink } from '@agentlab/core/local-rules';
import type { Config } from './config.ts';

export function connectorBox(c: Config, address: string): void {
  const link = c.hub ? connectorLink(c.hub, { name: c.name, url: address, token: c.token }) : '';
  const lines = [`Name      ${c.name}`, '', 'Connector address', address, '', 'Token', c.token];
  box(lines.join('\n'), ' Paste this into the connector ', { titleAlign: 'center', rounded: true });
  // outside the box, so the terminal wraps it as one link instead of the box cutting it into pieces
  if (link) log.message(`Open the hub’s form, already filled in:\n${link}`);
  else log.message('In the hub: your agent → Sign-ins → Connect your computer → Add.');
}

// What the person is told at the end: whether it comes back after a restart depends on what runs it
export const backgroundLine = (survivesRestart: boolean): string =>
  survivesRestart
    ? 'It keeps running in the background and starts again after a restart. agentlab-local stop ends it.'
    : 'It keeps running in the background. agentlab-local stop ends it.';

export const done = (line: string): void => {
  log.success(line);
};

export const failed = (line: string): void => {
  log.error(line);
  process.exitCode = 1;
};
