// Where the two builds are and whether this run can start the Python one.
import { describe } from 'bun:test';
import { resolve } from 'node:path';

// The workspace (the TS side runs from here); apps/parity/src is three folders down.
export const WORKSPACE = resolve(import.meta.dir, '../../..');

// The repo the Python parts run from: the checkout itself, or its read-only mount when the workspace is a copy.
export const REPO = process.env['AGENTLAB_PARITY_REPO'] ?? WORKSPACE;

export const PYTHON = process.env['AGENTLAB_PARITY_PYTHON'] ?? 'python3';

// Cases start real Python processes, so they run only where apps/parity/check.sh (or a person) says Python is there.
export const ENABLED = process.env['AGENTLAB_PARITY'] === '1';

const WHY_SKIPPED = 'parity cases need Python and its packages: apps/parity/check.sh runs them (AGENTLAB_PARITY=1)';
let told = false;

// A describe block for parity cases: skipped, with the reason said once per run, where Python can't be started.
export function describeParity(name: string, body: () => void): void {
  if (!ENABLED && !told) {
    told = true;
    process.stderr.write(`${WHY_SKIPPED}\n`);
  }
  describe.skipIf(!ENABLED)(name, body);
}
