// Checking a caller's key against the key file an agentctl render wrote.
import { sameKey } from '@agentlab/platform/auth';
import { readText } from '@agentlab/platform/files';

// Whether `given` is the key in `file`, compared in constant time; no key file (or an empty one) lets nobody in.
export function keyMatches(file: string, given: string): boolean {
  return sameKey(given, (readText(file) ?? '').trim());
}
