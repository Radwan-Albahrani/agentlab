// The spinner of steps.ts, on a thread of its own: agentctl blocks in synchronous commands (docker, git) for minutes,
// which would freeze a timer on the main thread. It draws only while the main thread isn't writing (the shared lock).
import { writeSync } from 'node:fs';

declare const self: Worker;

const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const labels = new Map<number, string>();
let shared: Int32Array | null = null;
let frame = 0;

self.onmessage = (e: MessageEvent<{ shared?: SharedArrayBuffer; id?: number; label?: string }>) => {
  if (e.data.shared) shared = new Int32Array(e.data.shared);
  if (e.data.id !== undefined && e.data.label !== undefined) labels.set(e.data.id, e.data.label);
};

setInterval(() => {
  if (!shared) return;
  const label = labels.get(Atomics.load(shared, 1));
  if (!label || Atomics.compareExchange(shared, 0, 0, 1) !== 0) return;
  try {
    writeSync(1, `\r\u001B[2K${FRAMES[frame++ % FRAMES.length]} ${label}`);
  } finally {
    Atomics.store(shared, 0, 0);
  }
}, 80);
