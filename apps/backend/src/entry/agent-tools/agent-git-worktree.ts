import { gitWorktree } from '../../features/toolbox/index.ts';

process.exit(gitWorktree(process.argv.slice(2)));
