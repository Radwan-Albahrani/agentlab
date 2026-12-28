// The build pins that are a program the agent image runs. The dependency job runs a new one on this machine before it
// takes it: an upstream build can raise what it asks of the processor without saying so, and only running it tells.
// (git is built from source and node is an image; rtk-oss is left out by the image build where it cannot run.)
import { CBM_ASSET, PCTX_ASSET, TTYD_ASSET } from './sources.ts';

export interface Program {
  url: string;
  file: string; // the download's name
  member?: string; // the program inside it, when the download is a tar.gz
  sum: string; // the download's pinned sha256
}

const RELEASES = 'https://github.com';

// The program behind `pin` (<version>@sha256:<hex>) of a build pin, or undefined when it has none to run.
export function programOf(name: string, pin: string): Program | undefined {
  const [version = '', sum = ''] = pin.split('@sha256:');
  if (name === 'codebase-memory-mcp')
    return {
      url: `${RELEASES}/DeusData/codebase-memory-mcp/releases/download/v${version}/${CBM_ASSET}`,
      file: CBM_ASSET,
      member: 'codebase-memory-mcp',
      sum,
    };
  if (name === 'pctx')
    return {
      url: `${RELEASES}/portofcontext/pctx/releases/download/v${version}/${PCTX_ASSET}`,
      file: PCTX_ASSET,
      member: 'pctx-x86_64-unknown-linux-gnu/pctx',
      sum,
    };
  if (name === 'ttyd')
    return { url: `${RELEASES}/tsl0922/ttyd/releases/download/${version}/${TTYD_ASSET}`, file: TTYD_ASSET, sum };
  return undefined;
}

const SIGILL_EXIT = 132;

// Why a program that ended with `code` is not taken, for people.
export function doesNotRun(code: number, said: string): string {
  const why =
    code === SIGILL_EXIT
      ? 'it needs processor instructions this machine does not have (illegal instruction)'
      : `it does not start (exit ${code}${said ? `: ${said.slice(0, 200)}` : ''})`;
  return `It does not run on this machine: ${why}`;
}
