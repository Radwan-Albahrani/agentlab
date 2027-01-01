// What was measured of the commands the throttle runs, by job signature (peaks.service.ts keeps the files).
import { PEAK_HISTORY } from './settings.ts';
import { alikeOf } from './throttle-run.ts';

export type Measured = Record<string, number[]>; // by job signature, the last few runs

const ALIKE_HISTORY = 50; // runs of one command on any file

// A file's runs, also those of each command on any file (utils/throttle-run.ts, alikeOf).
export class Runs {
  readonly measured: Measured;
  private readonly alike = new Map<string, number[]>();

  constructor(measured: Measured) {
    this.measured = measured;
    for (const [signature, values] of Object.entries(measured)) this.addAlike(signature, values);
  }

  // Its own last runs, or those of the same command on other files.
  of(signature: string): readonly number[] {
    return this.measured[signature] ?? this.alike.get(alikeOf(signature) ?? '') ?? [];
  }

  add(signature: string, value: number): void {
    this.measured[signature] = [...(this.measured[signature] ?? []), value].slice(-PEAK_HISTORY);
    this.addAlike(signature, [value]);
  }

  private addAlike(signature: string, values: readonly number[]): void {
    const key = alikeOf(signature);
    if (key !== undefined) this.alike.set(key, [...(this.alike.get(key) ?? []), ...values].slice(-ALIKE_HISTORY));
  }
}
