// Quiet output for long commands (agentctl update): a line per step with a check and its short result, then a summary.
// The detailed lines (say, Plan.do) go to a log instead of the terminal; warnings and failures still print in full.
// In a terminal the running step has a spinner (spinner.ts, on its own thread); elsewhere each step is one plain line.
// --verbose, or AGENTLAB_VERBOSE=1, keeps the detailed output.
import { writeSync } from 'node:fs';
import { OUT, writeNow } from './util.ts';

export const VERBOSE_ENV = 'AGENTLAB_VERBOSE';
export const WIDTH = 80; // every line fits a terminal this wide
export const LABEL = 20;

export function verbose(flag: boolean, env: Record<string, string | undefined> = process.env): boolean {
  return flag || ['1', 'true', 'yes'].includes((env[VERBOSE_ENV] ?? '').toLowerCase());
}

// `✓ label   result`, the result cut to fit WIDTH.
export function line(mark: string, label: string, result: string): string {
  const room = WIDTH - 2 - LABEL - 1;
  const short = result.length > room ? `${result.slice(0, room - 1)}…` : result;
  return `${mark} ${label.padEnd(LABEL)} ${short}`.trimEnd();
}

export interface Sink {
  tty: boolean;
  write: (text: string) => void;
}

const stdout: Sink = { tty: Boolean(process.stdout.isTTY), write: (text) => writeSync(1, text) };

export class Steps {
  private readonly sink: Sink;
  private readonly shared = new Int32Array(new SharedArrayBuffer(8)); // [lock, running step id]
  private worker: Worker | null = null;
  private next = 1;
  readonly on: boolean; // quiet: the steps print; verbose (or --json): they don't, and the details do

  constructor(quiet: boolean, sink: Sink = stdout) {
    this.sink = sink;
    this.on = quiet && !OUT.json;
    if (!this.on) return;
    OUT.quiet = true;
    OUT.pause = (write) => {
      this.held(write);
    };
  }

  // Run `fn` as the step `label`; its result line from what it returns. A failure marks the step and goes on up.
  async run<T>(label: string, fn: () => T | Promise<T>, result: (value: T) => string): Promise<T> {
    if (!this.on) return await fn();
    const id = this.next++;
    this.spin(id, label);
    let value: T;
    try {
      value = await fn();
    } catch (error) {
      this.finish(line('✗', label, 'failed'));
      throw error;
    }
    this.finish(line('✓', label, result(value)));
    return value;
  }

  // A step that didn't run its own code (what another step already did), or a warning step.
  mark(label: string, result: string, ok = true): void {
    if (!this.on) return;
    this.held(() => {
      this.sink.write(`${line(ok ? '✓' : '!', label, result)}\n`);
    });
  }

  // The closing line, indented under the steps; the detailed output back on.
  done(summary: string): void {
    if (!this.on) return;
    this.stop();
    this.sink.write(`  ${summary}\n`);
    OUT.quiet = false;
    OUT.pause = writeNow;
  }

  // Stop drawing without a summary (a failure, or the command handing over to another process).
  stop(): void {
    if (this.worker) this.held(() => Atomics.store(this.shared, 1, 0));
    this.worker?.terminate();
    this.worker = null;
  }

  private spin(id: number, label: string): void {
    if (!this.sink.tty) return;
    if (!this.worker) {
      this.worker = new Worker(new URL('spinner.ts', import.meta.url).href);
      this.worker.unref();
      this.worker.postMessage({ shared: this.shared.buffer });
    }
    this.worker.postMessage({ id, label });
    Atomics.store(this.shared, 1, id);
  }

  private finish(text: string): void {
    this.held(() => {
      Atomics.store(this.shared, 1, 0);
      this.sink.write(`${text}\n`);
    });
  }

  // Write with the spinner kept off the line: take the lock from it, clear its frame, write, give the lock back.
  private held(write: () => void): void {
    if (!this.worker) {
      write();
      return;
    }
    while (Atomics.compareExchange(this.shared, 0, 0, 1) !== 0) Atomics.wait(this.shared, 0, 1, 5);
    try {
      this.sink.write('\r\u001B[2K');
      write();
    } finally {
      Atomics.store(this.shared, 0, 0);
    }
  }
}
