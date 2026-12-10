// The running step of steps.ts, drawn on a thread of its own: agentctl blocks in synchronous commands (docker, git) for
// minutes, which would freeze a timer on the main thread. It draws only while the main thread isn't writing (the shared
// lock), and only the running line, over itself, so nothing above it flickers.
import { writeSync } from 'node:fs';
import { activeLine, MIN_WIDTH, PLAIN, type Progress, type Style, width } from '@/core/utils/look.ts';

declare const self: Worker;

interface Step {
  label: string;
  started: number;
  progress?: Progress;
}

interface Message {
  shared?: SharedArrayBuffer;
  style?: Style;
  id?: number;
  label?: string;
  started?: number;
  progress?: Progress;
}

const steps = new Map<number, Step>();
let shared: Int32Array | null = null;
let style: Style = PLAIN;
let frame = 0;

self.onmessage = (e: MessageEvent<Message>) => {
  const m = e.data;
  if (m.shared) shared = new Int32Array(m.shared);
  if (m.style) style = m.style;
  if (m.id !== undefined && m.label !== undefined)
    steps.set(m.id, { label: m.label, started: m.started ?? Date.now() });
  const step = m.id === undefined ? undefined : steps.get(m.id);
  if (step && m.progress) step.progress = m.progress;
};

function columns(): number | undefined {
  try {
    return process.stdout.getWindowSize()[0];
  } catch {
    return process.stdout.columns;
  }
}

setInterval(() => {
  if (!shared) return;
  const step = steps.get(Atomics.load(shared, 1));
  if (!step || Atomics.compareExchange(shared, 0, 0, 1) !== 0) return;
  try {
    const cols = columns();
    const w = cols !== undefined && cols < MIN_WIDTH ? cols - 1 : width(cols);
    const text = activeLine(style, w, frame++, step.label, (Date.now() - step.started) / 1000, step.progress);
    writeSync(1, `\r${text}\u001B[K`); // over the old frame, no blank line between
  } finally {
    Atomics.store(shared, 0, 0);
  }
}, 80);
