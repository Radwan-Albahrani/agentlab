// A file's size and time as one string, so a changed key file is seen; '' when there is none.
import { statSync } from 'node:fs';

export function stampOf(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}
