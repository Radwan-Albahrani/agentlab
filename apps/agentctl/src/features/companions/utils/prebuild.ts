// The companion template a release carries (dist/companion-template), built by the launcher with the release: the
// previous release's when none of its inputs changed (--previous <the previous release's folder>).
import { join, relative } from 'node:path';
import { REPO } from '../../../utils/util.ts';
import { prebuild, PREBUILT } from './template.ts';

const [flag, previous] = process.argv.slice(2);
process.stdout.write(
  `companion template ${prebuild(PREBUILT, flag === '--previous' && previous ? join(previous, relative(REPO, PREBUILT)) : null)}\n`,
);
