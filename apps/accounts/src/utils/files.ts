// Writing the tools' own files whole, through @agentlab/platform/files, keeping the mode a file already has.
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomic } from '@agentlab/platform/files';

// mode: 0o600 for anything private (it is that from the file's creation); without one, a file that is there keeps its
// own mode (a tool's 0600 config holding tokens stays private). The folder is made when missing.
export function writeText(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const kept = mode ?? existingMode(path);
  writeFileAtomic(path, text, kept === undefined ? {} : { mode: kept });
}

function existingMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}
