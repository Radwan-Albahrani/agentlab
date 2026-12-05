// Whose failure a red CI run on an upgrade was, from its red jobs run again on the candidate and on the base alone
// (the same commit of main, the same overlay). Only a job red on the candidate again while the base is not red holds
// the upgrade back; red on the base too is main's own failure, green on the rerun is a flake. Either is still
// recorded, with its job's link, as a bug to fix.
import { redJobs, type Failure, type Flake, type JobResult, type Verdict } from './machine.ts';

export interface Decided {
  url: string;
  log: string;
  jobs: JobResult[];
}

export function attribute(first: Failure, rerun: Decided, control: Decided): Verdict {
  const upgrade: string[] = [];
  const flakes: Flake[] = [];
  const baseRed: string[] = [];
  const on = (run: Decided | Failure, job: string): JobResult | undefined => run.jobs.find((j) => j.name === job);
  for (const job of redJobs(first.jobs)) {
    const base = on(control, job);
    if (base?.ok === false) {
      flakes.push({ job, url: base.url || control.url, kind: 'main', log: control.log });
      baseRed.push(job);
    } else if (on(rerun, job)?.ok === true) {
      flakes.push({ job, url: on(first, job)?.url || first.url, kind: 'flaky', log: first.log });
    } else {
      upgrade.push(job);
    }
  }
  const log = upgrade.length
    ? [`${upgrade.join(', ')} failed with the upgrade twice and passed without it.`, rerun.log || first.log].join('\n')
    : '';
  return { upgrade, url: upgrade.length ? rerun.url || first.url : '', log, flakes, baseRed };
}
