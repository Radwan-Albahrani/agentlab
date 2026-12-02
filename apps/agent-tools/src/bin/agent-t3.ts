import { main } from '../t3state.ts';

process.exit(
  main(process.argv.slice(2), { stdout: (t) => process.stdout.write(t), stderr: (t) => process.stderr.write(t) }),
);
