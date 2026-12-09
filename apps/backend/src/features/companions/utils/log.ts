// The end of a companion's log, for the hub's Logs tab.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { LOG_TAIL } from './view.ts';

// (end of the log, its mtime in seconds); ('', 0) before it ever ran.
export function tail(path: string): { text: string; at: number } {
  try {
    const fd = openSync(path, 'r');
    try {
      const size = fstatSync(fd).size;
      const start = Math.max(0, size - LOG_TAIL);
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      return { text: buf.toString('utf8'), at: statSync(path).mtimeMs / 1000 };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { text: '', at: 0 };
  }
}
