// The companion template a release carries (dist/companion-template), built by the launcher with the release.
import { prebuild, PREBUILT } from './template.ts';

prebuild(process.argv[2] ?? PREBUILT);
